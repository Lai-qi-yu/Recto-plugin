"use strict";

// Recto Hub view, collection picker, and list/detail UI

// Extracted from main.js lines 29165-32290.

const __recto_account = require("../account.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_hub_pane = require("../hub/pane.js");
const __recto_hub_progress = require("../hub/progress.js");
const __recto_library_citations = require("../library/citations.js");
const __recto_library_intake = require("../library/intake.js");
const __recto_library_public_api = require("../library/public-api.js");
const __recto_library_setup = require("../library/setup.js");
const __recto_modals = require("../modals.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_ui_brand = require("../ui/brand.js");
const __recto_ui_confetti = require("../ui/confetti.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

// T106：分类选择框。可搜索；允许新建时，输入的路径不存在就多一项「新建分类」。
// 用 SuggestModal 而不是层层子菜单：分类多时子菜单找不到东西。
let rectoCollectionPickerClass = null;
function openRectoCollectionPicker(app, options) {
	const api = __recto_runtime.obsidian;
	if (typeof api.SuggestModal !== "function") return null;
	if (!rectoCollectionPickerClass) {
		rectoCollectionPickerClass = class RectoCollectionPicker extends api.SuggestModal {
			constructor(appRef, opts) {
				super(appRef);
				this.opts = opts;
				this.modalEl.addClass("recto-ui", "recto-collection-picker");
				this.setPlaceholder(opts.placeholder || __recto_ui_i18n.rectoUiText("collections.pickerPlaceholder"));
				if (typeof this.setInstructions === "function") {
					this.setInstructions([
						{ command: "↑↓", purpose: __recto_ui_i18n.rectoUiText("collections.pickerSelect") },
						{ command: "↵", purpose: opts.actionLabel },
						{ command: "esc", purpose: __recto_ui_i18n.rectoUiText("collections.pickerCancel") },
					]);
				}
			}
			getSuggestions(query) {
				const text = String(query || "").trim();
				const needle = text.toLowerCase();
				const items = [];
				if (this.opts.allowTop && !needle) items.push({ kind: "top", parts: [] });
				for (const parts of this.opts.paths) {
					if (!needle || parts.join(" / ").toLowerCase().includes(needle)) items.push({ kind: "path", parts });
				}
				if (this.opts.allowCreate && text) {
					const parts = text.split(/\s+\/\s+/).map(part => part.trim()).filter(Boolean);
					const valid = parts.length && parts.every(part => !__recto_zotero_metadata.validateRectoCollectionName(part).error);
					if (valid && !this.opts.paths.some(path => __recto_zotero_metadata.sameRectoCollectionParts([path], [parts]))) items.push({ kind: "create", parts });
				}
				return items;
			}
			renderSuggestion(item, el) {
				el.addClass("recto-collection-picker-item");
				if (item.kind === "create") el.addClass("is-create");
				__recto_ui_brand.setChromeIcon(el.createSpan({ cls: "recto-collection-picker-icon", attr: { "aria-hidden": "true" } }),
					item.kind === "create" ? "folder-plus" : item.kind === "top" ? "folder-root" : "folder");
				const text = item.kind === "create" ? __recto_ui_i18n.rectoUiText("collections.createNamed", { name: item.parts.join(" / ") })
					: item.kind === "top" ? __recto_ui_i18n.rectoUiText("collections.topLevel") : item.parts.join(" / ");
				el.createSpan({ cls: "recto-collection-picker-text", text });
			}
			onChooseSuggestion(item) {
				this.opts.onChoose(item.parts, item.kind === "create");
			}
		};
	}
	const modal = new rectoCollectionPickerClass(app, options);
	modal.open();
	return modal;
}

function createRectoHubViewClass(api) {
	return class RectoHubView extends api.ItemView {
		constructor(leaf, plugin) {
			super(leaf);
			this.plugin = plugin;
			this.entries = [];
			this.visible = [];
			this.tree = [];
			// 分类 / 筛选 / 排序 / 折叠从上次的持久化状态起步；query 每次都是空的，不记搜索词。
			const viewState = __recto_hub_model.normalizeHubViewState(plugin.settings && plugin.settings.hubViewState);
			const { collapsedPaths, ...filters } = viewState;
			this.collapsedPaths = new Set(collapsedPaths);
			this.filters = { query: "", ...filters };
			this.persistedViewState = JSON.stringify(viewState);
			// selectedRecordId 是「当前行」（右栏单篇详情看它）；selectedIds 是多选集合。
			// 两者分开：多选时仍有一个当前行，键盘上下键才有落脚点。
			this.selectedRecordId = "";
			this.selectedIds = new Set();
			this.anchorRecordId = "";
			this.titleMode = "original"; // "original" | "translated"
			this.authorsExpanded = false;
			this.abstractExpanded = false;
			this.queueExpanded = false;
			this.renderedCount = 0;
			this.searchTimer = null;
			this.loadError = "";
			this.unsubscribeTaskQueue = null;
			// 「N 篇已退出选择」那条提示：连着改筛选时替换上一条，不叠。
			this.deselectNotice = null;
			// 窄栏两个纯状态（T86-A）：哪一栏在前台、分类抽屉开没开。**它们不是宽度判断**——
			// 断点全写在 styles.css 的 @container 里，宽档下这两个 class 根本没有对应规则，
			// 于是「返回列表」「关抽屉」在宽档就是视觉无操作，整条链路一次 getComputedStyle 都不需要。
			this.activePane = "list"; // "list" | "detail"
			// 窄栏抽屉与宽栏折叠分开控制；断点由 CSS 决定显示哪一个开关。
			this.navOpen = false;
			this.navCollapsed = false;
			this.navHoverTimer = null;
			// T121：左栏右键菜单与菜单引出的输入框还在时按住抽屉——菜单挂在 body 上，不在抽屉里。
			this.navHeld = false;
		}

		getViewType() { return __recto_hub_model.RECTO_HUB_VIEW_TYPE; }
		getDisplayText() { return __recto_ui_i18n.rectoUiText("hub.viewTitle"); }
		getIcon() { return __recto_ui_brand.RECTO_ICON_ID; }

		async onOpen() {
			const container = this.containerEl.children[1] || this.containerEl;
			container.empty();
			container.addClass("recto-hub-host");
			this.rootEl = container.createDiv({ cls: "recto-ui recto-hub" });
			// T141 公开样式钩子（docs/EXTENDING.md §6）：data-recto-* 只增不改，CSS 片段与其他插件可以依赖；
			// 类名与 data-hub-* 仍是内部实现。
			this.rootEl.dataset.rectoView = "hub";
			// 队列条常驻在最底部、横跨整个 Hub，所以 root 是纵向的，三栏收进 body。
			this.bodyEl = this.rootEl.createDiv({ cls: "recto-hub-body" });
			this.navEl = this.bodyEl.createDiv({ cls: "recto-hub-nav" });
			const main = this.bodyEl.createDiv({ cls: "recto-hub-main" });
			this.toolbarEl = main.createDiv({ cls: "recto-hub-toolbar" });
			this.crumbsEl = main.createDiv({ cls: "recto-hub-crumbs" });
			// 窄栏下详情是栈里的另一屏，这条是通往它的唯一入口（多选面板也只能从这儿进）。
			// 宽档由 CSS 收起，所以它在那边既点不到也不占位。
			this.paneJumpEl = main.createEl("button", { cls: "recto-hub-pane-jump" });
			this.listEl = main.createDiv({ cls: "recto-hub-list" });
			// T105：左栏「待补 PDF」时主区换成待补面板；快速添加框浮在工具栏下方。
			this.pendingEl = main.createDiv({ cls: "recto-hub-pending" });
			this.quickAddEl = main.createDiv({ cls: "recto-hub-quick-add is-hidden", attr: { role: "dialog", "aria-label": __recto_ui_i18n.rectoUiText("paperIntake.open") } });
			// T106：分类改动后的撤销条。Recto 的通知不放操作按钮，撤销就留在 Hub 自己里面。
			this.undoEl = main.createDiv({ cls: "recto-hub-undo is-hidden", attr: { role: "status", "aria-live": "polite" } });
			// T107：从系统拖 PDF 进列表区时的松开提示。
			this.mainEl = main;
			this.dropEl = main.createDiv({ cls: "recto-hub-drop is-hidden", attr: { "aria-hidden": "true" } });
			__recto_ui_brand.setChromeIcon(this.dropEl.createSpan({ cls: "recto-hub-drop-icon" }), "file-up");
			this.dropTextEl = this.dropEl.createSpan({ cls: "recto-hub-drop-text" });
			this.undoTextEl = this.undoEl.createSpan({ cls: "recto-hub-undo-text" });
			const undoButton = this.undoEl.createEl("button", { cls: "recto-hub-undo-button", text: __recto_ui_i18n.rectoUiText("collections.undo"), attr: { type: "button" } });
			undoButton.addEventListener("click", () => void this.undoCollectionChange());
			this.pendingMode = false;
			this.quickAddOpen = false;
			// 列头在滚动容器**里面**、sticky 在顶部（T86-A 第四轮）。放外面的话行的内容盒比列头窄
			// 一个滚动条宽度，差额全被 1fr 吃掉——列头的「作者」「年份」会比下面的数据整体右移；
			// 列宽改成百分比之后这个偏差还会再放大。同一个内容盒里就没有这回事，顺带得到常驻表头。
			this.headEl = this.listEl.createDiv({ cls: "recto-hub-head" });
			this.detailEl = this.bodyEl.createDiv({ cls: "recto-hub-detail" });
			// T176：两条拖动手柄是 body 里的独立 flex 项，夹在三栏之间；在哪一档出现由 @container 决定。
			this.paneWidths = __recto_hub_pane.normalizeHubPaneWidths(this.plugin.settings && this.plugin.settings.hubPaneWidths);
			__recto_hub_pane.applyRectoHubPaneWidths(this.rootEl, this.paneWidths);
			const navResizer = this.bodyEl.createDiv({ cls: "recto-hub-resizer is-nav" });
			const detailResizer = this.bodyEl.createDiv({ cls: "recto-hub-resizer is-detail" });
			this.bodyEl.insertBefore(navResizer, main);
			this.bodyEl.insertBefore(detailResizer, this.detailEl);
			__recto_hub_pane.bindRectoHubPaneResizer(this, "nav", navResizer, this.navEl);
			__recto_hub_pane.bindRectoHubPaneResizer(this, "detail", detailResizer, this.detailEl);
			// T149 导览的定位标记：用 data-rc-tour 而不是类名，改样式不会把导览弄丢；也不用公开的 data-recto-* 前缀（不变量 28）。
			this.rootEl.dataset.rcTour = "hub";
			this.navEl.dataset.rcTour = "nav";
			this.listEl.dataset.rcTour = "list";
			this.detailEl.dataset.rcTour = "detail";
			// T152 第 0 章：示例论文那一幕亮区跟着工具栏「添加」与快速添加框走。
			this.quickAddEl.dataset.rcTour = "quickadd";
			this.queueEl = this.rootEl.createDiv({ cls: "recto-hub-queue" });
			this.feedbackEl = main.createDiv({ cls: "recto-hub-feedback" });
			for (const key of ["selection", "queue"]) __recto_ui_i18n.bindRectoInlineFeedback(this, key, this.feedbackEl);
			for (const key of ["scan", "sync", "results", "compare"]) __recto_ui_i18n.bindRectoInlineFeedback(this.plugin, key, this.rootEl);
			// 列表本身可聚焦：行不是可聚焦元素，点行时焦点落到这个容器上，键盘导航才有主。
			this.listEl.tabIndex = 0;
			// 详情栏只在窄栏切过去时由 setActivePane 主动聚焦，不进 Tab 序。
			this.detailEl.tabIndex = -1;
			this.buildToolbar();
			this.resetLayout();
			this.registerDomEvent(this.listEl, "scroll", () => this.handleListScroll());
			this.registerDomEvent(this.listEl, "click", (event) => this.handleListClick(event));
			this.registerDomEvent(this.listEl, "dblclick", (event) => this.handleListDoubleClick(event));
			this.registerDomEvent(this.listEl, "contextmenu", (event) => this.handleListContextMenu(event));
			this.registerDomEvent(this.listEl, "keydown", (event) => this.handleListKeydown(event));
			this.registerDomEvent(this.navEl, "click", (event) => this.handleNavClick(event));
			this.registerDomEvent(this.navEl, "contextmenu", (event) => this.handleNavContextMenu(event));
			// T106：论文行拖到左栏分类。默认移动，按住 Ctrl（Mac 为 ⌥）为添加。
			this.registerDomEvent(this.listEl, "dragstart", (event) => this.handlePaperDragStart(event));
			this.registerDomEvent(this.listEl, "dragend", () => this.endPaperDrag());
			this.registerDomEvent(this.detailEl, "dragstart", (event) => this.handleDetailDragStart(event));
			this.registerDomEvent(this.navEl, "dragover", (event) => this.handleNavDragOver(event));
			this.registerDomEvent(this.navEl, "dragleave", (event) => this.handleNavDragLeave(event));
			this.registerDomEvent(this.navEl, "drop", (event) => this.handleNavDrop(event));
			this.registerDomEvent(this.mainEl, "dragover", (event) => this.handleMainDragOver(event));
			this.registerDomEvent(this.mainEl, "dragleave", (event) => this.handleMainDragLeave(event));
			this.registerDomEvent(this.mainEl, "drop", (event) => this.handleMainDrop(event));
			this.registerDomEvent(this.crumbsEl, "click", (event) => this.handleCrumbClick(event));
			this.registerDomEvent(this.headEl, "click", (event) => this.handleHeadClick(event));
			// Hub 的筛选控件（列头、分类/阅读状态、面包屑、队列折叠）都是裸 div/span——
			// 结构是 T69 方案 C 的分栏布局定的，不动结构。标了 role="button" + tabindex 之后就必须
			// 自己实现激活：span 没有原生 Enter/Space。列头早就是这么接的，这里把那条先例抽出来复用，
			// 而不是再抄四遍。焦点环不用管——styles.css 的 `.recto-ui [tabindex]:focus-visible` 通吃。
			for (const [el, handler] of [
				[this.headEl, (event) => this.handleHeadClick(event)],
				[this.navEl, (event) => this.handleNavClick(event)],
				[this.crumbsEl, (event) => this.handleCrumbClick(event)],
				[this.queueEl, (event) => this.handleQueueClick(event)],
			]) {
				this.registerDomEvent(el, "keydown", (event) => {
					if (event.key !== "Enter" && event.key !== " ") return;
					// Native buttons activate themselves; forwarding would toggle the scope twice.
					if (event.target.closest && event.target.closest("button, input")) return;
					event.preventDefault();
					handler(event);
				});
			}
			this.registerDomEvent(this.detailEl, "click", (event) => this.handleDetailClick(event));
			this.registerDomEvent(this.detailEl, "contextmenu", (event) => this.handleDetailContextMenu(event));
			this.registerDomEvent(this.queueEl, "click", (event) => this.handleQueueClick(event));
			this.registerDomEvent(this.paneJumpEl, "click", () => this.setActivePane("detail"));
			// 详情栏里按 Esc 回列表。宽档下它只是把 activePane 写回 "list"，没有对应 CSS 规则，
			// 看不出任何变化——列表那条 Esc（收回多选）在 handleListKeydown 里，两者互不相干。
			this.registerDomEvent(this.detailEl, "keydown", (event) => {
				if (event.target && event.target.closest && event.target.closest(".recto-hub-note")) return;
				const goto = event.key === "Enter" && event.target && event.target.closest ? event.target.closest("[data-hub-goto-collection]") : null;
				if (goto) {
					event.preventDefault();
					this.gotoCollection(goto.dataset.hubGotoCollection);
					return;
				}
				if (event.key !== "Escape" && event.key !== "ArrowLeft") return;
				event.preventDefault();
				this.setActivePane("list", { focus: true });
			});
			// 快速添加框：点框与「添加」按钮以外的地方或按 Esc 收起，后台处理照常进行。
			this.registerDomEvent(document, "click", (event) => {
				// 打开它的那一下点击（侧边栏按钮、命令面板）稍后才冒泡到这里，不能把刚打开的框又关掉。
				if (!this.quickAddOpen || event.timeStamp <= this.quickAddOpenedAt) return;
				const inside = event.target && event.target.closest ? event.target.closest(".recto-hub-quick-add, .recto-hub-add-button") : null;
				if (!inside) this.closeQuickAdd();
			});
			this.registerDomEvent(this.quickAddEl, "keydown", (event) => {
				if (event.key !== "Escape") return;
				event.preventDefault();
				event.stopPropagation();
				this.closeQuickAdd(true);
			});
			// 分类抽屉：点抽屉与开关以外的任何地方就关掉。宽档下 navOpen 无 CSS 对应，翻它没有副作用。
			this.registerDomEvent(document, "click", (event) => {
				if (!this.navOpen || this.navHeld) return;
				const inside = event.target && event.target.closest
					? event.target.closest(".recto-hub-nav, .recto-hub-nav-toggle, .menu")
					: null;
				if (!inside) this.setNavOpen(false);
			});
			this.registerDomEvent(this.navEl, "keydown", (event) => {
				if (event.key !== "Escape") return;
				event.preventDefault();
				this.setNavOpen(false);
			});
			// 卡片自己只**取消**待关闭，不负责打开——宽档下分类树是常驻列，鼠标扫过它不该翻任何 class。
			this.registerDomEvent(this.navEl, "mouseenter", () => this.cancelNavHoverClose());
			this.registerDomEvent(this.navEl, "mouseleave", () => {
				if (this.navOpen) this.closeNavAfterHover();
			});
			// 调整布局时回到列表并清除临时菜单状态，让 CSS 断点重新决定三/二/一栏。
			this.registerEvent(this.app.workspace.on("resize", () => this.resetLayout()));
			// 队列条订阅任务状态：切走再回来（甚至重启 Obsidian）都能把在途任务重新画出来。
			this.unsubscribeTaskQueue = this.plugin.onTaskQueueChanged(() => this.renderQueue());
			this.reload();
		}

		async onClose() {
			if (this.publishedSelectionKey && this.publishedSelectionKey !== "[]") {
				this.publishedSelectionKey = "[]";
				__recto_library_public_api.emitRectoHubSelectionChanged(this.app.workspace, []);
			}
			this.clearBrandConfetti();
			this.releaseBrandConfetti?.();
			this.releaseBrandConfetti = null;
			this.closeFlagMenu();
			this.closeContextMenu();
			this.closeReadMenu();
			this.finishHubNote();
			if (this.searchTimer) clearTimeout(this.searchTimer);
			this.searchTimer = null;
			this.cancelNavHoverClose();
			if (this.unsubscribeTaskQueue) this.unsubscribeTaskQueue();
			this.unsubscribeTaskQueue = null;
			if (this.unsubscribePaperIntake) this.unsubscribePaperIntake();
			this.unsubscribePaperIntake = null;
		}

		buildToolbar() {
			this.navToggleEl = this.toolbarEl.createEl("button", { cls: "recto-hub-icon-button recto-hub-nav-toggle recto-hub-nav-wide" });
			this.navDrawerToggleEl = this.toolbarEl.createEl("button", { cls: "recto-hub-icon-button recto-hub-nav-toggle recto-hub-nav-drawer" });
			for (const button of [this.navToggleEl, this.navDrawerToggleEl]) __recto_ui_brand.setChromeIcon(button, "menu");
			this.registerDomEvent(this.navToggleEl, "click", event => { event.stopPropagation(); this.toggleNav(); });
			this.registerDomEvent(this.navDrawerToggleEl, "click", event => { event.stopPropagation(); this.setNavOpen(!this.navOpen); });
			this.registerDomEvent(this.navDrawerToggleEl, "mouseenter", () => this.openNavOnHover());
			this.registerDomEvent(this.navDrawerToggleEl, "mouseleave", () => this.closeNavAfterHover());
			this.syncNavToggle();
			const brand = this.toolbarEl.createEl("button", { cls: "recto-brand recto-hub-brand-button", attr: { type: "button", "aria-label": __recto_ui_brand.RECTO_BRAND_NAME } });
			const mark = brand.createSpan({ cls: "recto-brand-mark" });
			mark.innerHTML = __recto_ui_brand.RECTO_MARK_MARKUP;
			brand.createSpan({ cls: "recto-brand-label", text: __recto_ui_brand.RECTO_BRAND_NAME });
			this.registerDomEvent(brand, "click", () => {
				this.clearBrandConfetti();
				this.prepareBrandConfetti();
				this.stopBrandConfetti = __recto_ui_confetti.playRectoBrandConfetti(this.rootEl, brand);
			});
			this.prepareBrandConfetti();
			const search = this.toolbarEl.createDiv({ cls: "recto-hub-search" });
			__recto_ui_brand.setChromeIcon(search.createSpan({ cls: "recto-hub-search-icon" }), "search");
			this.searchInput = search.createEl("input", {
				type: "search",
				placeholder: __recto_ui_i18n.rectoUiText("hub.searchPlaceholder"),
			});
			this.registerDomEvent(this.searchInput, "input", () => {
				if (this.searchTimer) clearTimeout(this.searchTimer);
				this.searchTimer = setTimeout(() => {
					this.filters.query = this.searchInput.value;
					this.applyFilters();
				}, 120);
			});
			// T105：「添加」是论文库最常用的操作之一，用带文字的按钮，紧挨搜索框。
			const addButton = this.toolbarEl.createEl("button", { cls: "recto-hub-add-button", attr: { type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" } });
			this.addButtonEl = addButton;
			addButton.dataset.rcTour = "add";
			__recto_ui_brand.setChromeIcon(addButton.createSpan({ cls: "recto-hub-add-icon", attr: { "aria-hidden": "true" } }), "plus");
			this.addButtonLabelEl = addButton.createSpan({ cls: "recto-hub-add-label", text: __recto_ui_i18n.rectoUiText("hub.add") });
			addButton.setAttribute("title", __recto_ui_i18n.rectoUiText("paperIntake.open"));
			this.registerDomEvent(addButton, "click", () => this.toggleQuickAdd());
			if (typeof this.plugin.onPaperIntakeChanged === "function") {
				this.unsubscribePaperIntake = this.plugin.onPaperIntakeChanged(() => this.handlePaperIntakeChanged());
			}
			// 额度常驻在工具栏（T59）：未登录时它就是登录入口，点开的是同一个账号弹窗。
			// 列表刷新靠任务收尾 / 导入 / 删除等路径主动调 reload，不再放手动「刷新」按钮。
			// T107-B：与品牌右侧那根对称的分隔线，把工具栏读成「品牌 | 搜索+添加 | 账号+设置」三组。
			this.toolbarEl.createSpan({ cls: "recto-hub-toolbar-sep", attr: { "aria-hidden": "true" } });
			this.creditsEl = this.toolbarEl.createEl("button", { cls: "recto-hub-credits" });
			this.registerDomEvent(this.creditsEl, "click", () => {
				this.plugin.openAccountModal({ onChange: () => this.refreshCreditsBadge() });
			});
			this.refreshCreditsBadge();
			// 设置入口就在额度旁边：Hub 是常驻工作面，从这里回设置比翻 Obsidian 的设置树快得多。
			const settingsButton = this.toolbarEl.createEl("button", { cls: "recto-hub-icon-button" });
			this.settingsButtonEl = settingsButton;
			settingsButton.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("hub.settings"));
			settingsButton.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.settings"));
			__recto_ui_brand.setChromeIcon(settingsButton, "settings");
			this.registerDomEvent(settingsButton, "click", () => this.plugin.openRectoSettings());
		}

		getPaperIntakePendingCount() {
			return typeof this.plugin.getPaperIntakePending === "function" ? this.plugin.getPaperIntakePending().length : 0;
		}

		// T105：快速添加加到当前选中的分类；看待补 PDF 或没选分类时加到「未分类」。
		getQuickAddTarget() {
			return this.pendingMode ? [] : __recto_zotero_metadata.hubCollectionPathToParts(this.filters.collectionPath);
		}

		openQuickAdd() {
			if (!this.quickAddEl) return;
			if (!this.quickAdd) {
				this.quickAdd = new __recto_modals.RectoPaperIntakeQuickAdd(this.plugin, {
					getTarget: () => this.getQuickAddTarget(),
					onRequestClose: (focus) => this.closeQuickAdd(focus),
				});
			}
			this.quickAddOpen = true;
			this.quickAddOpenedAt = typeof performance !== "undefined" ? performance.now() : 0;
			this.quickAddEl.removeClass("is-hidden");
			this.addButtonEl.addClass("is-active");
			this.addButtonEl.setAttribute("aria-expanded", "true");
			this.quickAdd.render(this.quickAddEl);
			this.quickAdd.focus();
		}

		closeQuickAdd(focus = false) {
			if (!this.quickAddOpen) return;
			this.quickAddOpen = false;
			this.quickAddEl.addClass("is-hidden");
			this.addButtonEl.removeClass("is-active");
			this.addButtonEl.setAttribute("aria-expanded", "false");
			if (focus && typeof this.addButtonEl.focus === "function") this.addButtonEl.focus();
		}

		toggleQuickAdd() {
			if (this.quickAddOpen) this.closeQuickAdd();
			else this.openQuickAdd();
		}

		// 进出「待补 PDF」：主区在论文列表与待补面板之间切换，筛选条件原样保留。
		setPendingMode(on) {
			this.pendingMode = !!on && this.getPaperIntakePendingCount() > 0;
			this.rootEl.toggleClass("is-pending-view", this.pendingMode);
			if (this.pendingMode) {
				this.setActivePane("list");
				if (!this.pendingPanel) this.pendingPanel = new __recto_modals.RectoPaperIntakePendingPanel(this.plugin, { onBack: () => this.setPendingMode(false) });
				this.pendingPanel.render(this.pendingEl);
			} else {
				this.pendingEl.empty();
			}
			this.syncNavState();
			if (this.quickAdd) this.quickAdd.renderTarget();
		}

		// T105-R：有待补时，列表第一行（紧挨列头）是一条特殊条目「N 篇论文待补 PDF · 查看」，点它进待补视图。
		// 用户在左栏、添加框、提示条三案中选了提示条，又定下放在列头下、取代第一篇的位置。
		renderPendingRow() {
			if (this.pendingRowEl) this.pendingRowEl.remove();
			this.pendingRowEl = null;
			const count = this.getPaperIntakePendingCount();
			if (!count || !this.listEl || !this.headEl) return;
			const row = this.listEl.createDiv({ cls: "recto-hub-pending-row", attr: { role: "button", tabindex: "0" } });
			row.dataset.hubPendingRow = "1";
			__recto_ui_brand.setChromeIcon(row.createSpan({ cls: "recto-hub-pending-row-icon", attr: { "aria-hidden": "true" } }), "file-warning");
			row.createSpan({ cls: "recto-hub-pending-row-text", text: __recto_ui_i18n.rectoUiText("hub.pendingBanner", { count }) });
			row.createSpan({ cls: "recto-hub-pending-row-link", text: __recto_ui_i18n.rectoUiText("hub.pendingView") });
			this.headEl.after(row);
			this.pendingRowEl = row;
		}

		handlePaperIntakeChanged() {
			const count = this.getPaperIntakePendingCount();
			this.renderPendingRow();
			if (this.pendingMode) {
				if (!count) this.setPendingMode(false);
				else if (this.pendingPanel && !this.pendingPanel.running) this.pendingPanel.render(this.pendingEl);
			}
			if (this.quickAdd) this.quickAdd.reconcile();
		}

		refreshCreditsBadge() {
			if (!this.creditsEl) return;
			const badge = __recto_account.describeHubCreditsBadge(this.plugin.settings);
			this.creditsEl.empty();
			this.creditsEl.setAttribute("title", badge.title);
			this.creditsEl.setAttribute("aria-label", badge.text);
			this.creditsEl.dataset.hubCredits = badge.tone;
			this.creditsEl.dataset.hubCreditsMode = badge.mode || "meter";
			// T107-B：账号按钮去掉描边后，靠前置小图标（与「添加」的加号同尺寸）表明它是可点的按钮。
			// T122：中间栏很窄时文字收起、只留图标（CSS 容器断点，JS 不量宽度）。页数模式两枚图标
			// 叠放：宽时是文档，收起后交叉换成账号头像——单独一个文档图标看不出是账号入口；
			// 余额偏低或用完时头像右上角亮一个点，数字仍在悬停提示里。
			const glyph = this.creditsEl.createSpan({ cls: "recto-hub-credits-glyph", attr: { "aria-hidden": "true" } });
			if (badge.tone === "signed-out") {
				__recto_ui_brand.setChromeIcon(glyph.createSpan({ cls: "recto-hub-credits-icon" }), "user");
				this.creditsEl.createSpan({ cls: "recto-hub-credits-label", text: badge.text });
				return;
			}
			__recto_ui_brand.setChromeIcon(glyph.createSpan({ cls: "recto-hub-credits-icon is-pages" }), "file-text");
			__recto_ui_brand.setChromeIcon(glyph.createSpan({ cls: "recto-hub-credits-icon is-account" }), "circle-user");
			glyph.createSpan({ cls: "recto-hub-credits-dot" });
			this.creditsEl.createSpan({ cls: "recto-hub-credits-label recto-hub-credits-pages", text: badge.text });
		}

		reload(options = {}) {
			this.closeFlagMenu();
			this.closeContextMenu();
			this.publicRecordCache = null;
			try {
				this.entries = this.plugin.getHubEntries();
				this.loadError = "";
			} catch (error) {
				this.entries = [];
				this.loadError = __recto_diagnostics.getUserFacingErrorMessage(error, "论文库暂时无法读取，请稍后重试。");
			}
			this.tree = __recto_zotero_metadata.buildZoteroCollectionTree(this.entries, this.plugin.rectoCollections?.paths);
			if (this.filters.collectionPath && !__recto_zotero_metadata.findZoteroCollectionTreeNode(this.tree, this.filters.collectionPath)) {
				this.filters.collectionPath = "";
			}
			this.renderNav();
			this.refreshCreditsBadge();
			// reload 是外部数据变化的入口（批次收尾、写回、恢复各调一次），不是用户改筛选，
			// 所以选择集缩水不在这里提示——否则批次一结束就跟一串与用户无关的 Notice。
			this.applyFilters({ quiet: true });
			this.renderQueue();
		}

		refreshUiLanguage() {
			const listScrollTop = this.listEl ? this.listEl.scrollTop : 0;
			const detailScrollTop = this.detailEl ? this.detailEl.scrollTop : 0;
			if (this.leaf && typeof this.leaf.updateHeader === "function") this.leaf.updateHeader();
			if (this.searchInput) this.searchInput.placeholder = __recto_ui_i18n.rectoUiText("hub.searchPlaceholder");
			if (this.settingsButtonEl) {
				this.settingsButtonEl.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("hub.settings"));
				this.settingsButtonEl.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.settings"));
			}
			if (this.addButtonLabelEl) this.addButtonLabelEl.setText(__recto_ui_i18n.rectoUiText("hub.add"));
			if (this.addButtonEl) this.addButtonEl.setAttribute("title", __recto_ui_i18n.rectoUiText("paperIntake.open"));
			if (this.quickAddEl) this.quickAddEl.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("paperIntake.open"));
			if (this.quickAdd && this.quickAddOpen) this.quickAdd.render(this.quickAddEl);
			if (this.pendingMode && this.pendingPanel) this.pendingPanel.render(this.pendingEl);
			this.renderNav();
			this.applyFilters({ quiet: true });
			this.renderQueue();
			if (this.listEl) this.listEl.scrollTop = listScrollTop;
			if (this.detailEl) this.detailEl.scrollTop = detailScrollTop;
		}

		// 「打开了一篇论文」只影响按「最近」在排或在筛的视图（T86-C）。别的情况下重排一次
		// 得到的顺序一模一样，却要把滚动位置和分块进度赔进去——而从 Hub 点开一篇论文，
		// 正是最常触发这个信号的操作。
		dependsOnReadingActivity() {
			return this.filters.sort === "recent" || this.filters.status === "recent";
		}

		// quiet：外部数据变化引起的重排（reload）不提示，只有用户自己改筛选时才提示。
		applyFilters(options = {}) {
			const detailKey = () => JSON.stringify([this.selectedRecordId, this.isBatchMode(), [...this.selectedIds].sort()]);
			const previousDetailKey = options.preserveDetail ? detailKey() : null;
			const listScrollTop = options.preserveScroll ? this.listEl.scrollTop : 0;
			const renderedCount = this.renderedCount;
			this.visible = __recto_hub_model.sortHubEntries(
				__recto_hub_model.filterHubEntries(this.entries, this.filters),
				this.filters.sort,
				this.filters.descending
			);
			const visibleIds = new Set(this.visible.map(entry => entry.recordId));
			// 看不见的条目一律退出选择：绝不能让筛掉的论文被批量转换。
			const wasBatch = this.selectedIds.size >= 2;
			let dropped = 0;
			for (const id of Array.from(this.selectedIds)) {
				if (!visibleIds.has(id)) {
					this.selectedIds.delete(id);
					dropped++;
				}
			}
			// 多选缩水必须说一句：面板上「已选 N 篇」悄悄变小，用户还以为选着原来那 20 篇。
			// 单选被筛掉不提示——右栏当场换成另一篇，本身已经说清楚了。
			if (dropped && wasBatch && !options.quiet) {
				// 搜索框是 120ms 防抖的，连着打字会一句叠一句；替换掉上一条而不是堆起来。
				if (this.deselectNotice && typeof this.deselectNotice.hide === "function") this.deselectNotice.hide();
				this.deselectNotice = __recto_ui_i18n.setRectoInlineFeedback(this, "selection", __recto_ui_i18n.rectoUiText("notice.selectionDropped", { count: dropped }));
			}
			if (this.anchorRecordId && !visibleIds.has(this.anchorRecordId)) this.anchorRecordId = "";
			if (this.selectedRecordId && !visibleIds.has(this.selectedRecordId)) this.selectedRecordId = "";
			if (!this.selectedRecordId && this.visible.length) this.selectedRecordId = this.visible[0].recordId;
			this.persistViewState();
			this.renderCrumbs();
			this.renderHead();
			this.renderList();
			if (options.preserveScroll) {
				while (this.renderedCount < Math.min(renderedCount, this.visible.length)) this.appendListChunk();
				this.listEl.scrollTop = listScrollTop;
			}
			if (!options.preserveDetail || previousDetailKey !== detailKey()) this.renderDetail();
			this.renderPaneJump();
			if (this.quickAdd && this.quickAddOpen) this.quickAdd.renderTarget();
		}

		// applyFilters 与分类树开合共用持久化。只有值真的变了才落盘——
		// reload 每次写回、每次批次收尾都会走到这里，无脑 save 等于给 data.json 加一串空写。
		persistViewState() {
			const next = JSON.stringify(__recto_hub_model.normalizeHubViewState({ ...this.filters, collapsedPaths: [...this.collapsedPaths] }));
			if (next === this.persistedViewState) return;
			this.persistedViewState = next;
			this.plugin.settings.hubViewState = JSON.parse(next);
			void this.plugin.save();
		}

		// 已选条目（按当前可见顺序），批量面板与批量操作都以它为准。
		getSelectedEntries() {
			if (this.selectedIds.size <= 1) {
				const single = this.getSelectedEntry();
				return single ? [single] : [];
			}
			return this.visible.filter(entry => this.selectedIds.has(entry.recordId));
		}

		isBatchMode() {
			return this.selectedIds.size >= 2;
		}

		prepareBrandConfetti() {
			const doc = this.rootEl.ownerDocument;
			if (this.releaseBrandConfetti && this.brandConfettiDocument === doc && __recto_ui_confetti.rectoBrandConfettiSessions.has(doc)) return;
			// Obsidian can adopt this view into another window without rebuilding it.
			this.releaseBrandConfetti?.();
			this.brandConfettiDocument = doc;
			this.releaseBrandConfetti = __recto_ui_confetti.prepareRectoBrandConfetti(this.rootEl);
		}

		clearBrandConfetti() {
			if (this.stopBrandConfetti) this.stopBrandConfetti();
			this.stopBrandConfetti = null;
		}

		// 只重置临时布局状态，不重画列表/详情，保留选中论文、滚动位置与 Note 编辑节点。
		// 旧 navCollapsed 偏好已不再读取或写入，否则重开/拉宽仍会把分类栏永久隐藏。
		resetLayout() {
			this.clearBrandConfetti();
			this.closeFlagMenu();
			this.closeContextMenu();
			this.closeReadMenu();
			this.setActivePane("list");
			this.setNavOpen(false);
			this.setNavCollapsed(false);
		}

		// ----- 面板形态：只翻 class，不测宽；断点全在 styles.css 的 @container 里。
		// options.focus 只由**键盘**路径传 true（← / →）。鼠标点行不搬焦点：宽档下详情栏与列表同屏，
		// 搬过去会把焦点从列表偷走、方向键当场失灵；而鼠标用户本来也不靠焦点，返回按钮就在眼前。
		setActivePane(pane, options = {}) {
			const next = pane === "detail" ? "detail" : "list";
			if (this.activePane === next) return;
			this.activePane = next;
			if (this.rootEl) this.rootEl.toggleClass("is-pane-detail", next === "detail");
			if (!options.focus) return;
			const target = next === "detail" ? this.detailEl : this.listEl;
			if (target && typeof target.focus === "function") target.focus();
		}

		setNavOpen(open) {
			this.navOpen = !!open;
			if (!this.navOpen) this.navHeld = false;
			this.cancelNavHoverClose();
			if (this.rootEl) this.rootEl.toggleClass("is-nav-open", this.navOpen);
			this.syncNavToggle();
		}

		setNavCollapsed(collapsed) {
			this.navCollapsed = !!collapsed;
			if (this.rootEl) this.rootEl.toggleClass("is-nav-collapsed", this.navCollapsed);
			this.syncNavToggle();
		}

		// 宽栏按钮临时收起分类树；窄栏抽屉由另一按钮单独控制。
		toggleNav() {
			this.setNavCollapsed(!this.navCollapsed);
		}

		openNavOnHover() {
			this.setNavOpen(true);
		}

		cancelNavHoverClose() {
			if (!this.navHoverTimer) return;
			clearTimeout(this.navHoverTimer);
			this.navHoverTimer = null;
		}

		// 开关与卡片共用这一个计时器：从一个移到另一个时，后到的 mouseenter 会在它到点前把它清掉。
		closeNavAfterHover() {
			this.cancelNavHoverClose();
			if (this.navHeld) return;
			this.navHoverTimer = setTimeout(() => {
				this.navHoverTimer = null;
				this.setNavOpen(false);
			}, __recto_hub_model.HUB_NAV_HOVER_CLOSE_MS);
		}

		// T121：Obsidian 的 Menu 挂在 body 上，鼠标移进菜单就是离开抽屉、点菜单项就是点抽屉外，
		// 两条都会把抽屉收掉，菜单引出的「新建/改名」输入框随之画在看不见的地方。
		holdNavOpen() {
			this.navHeld = true;
			this.cancelNavHoverClose();
		}

		// 放开后照常处理：指针已不在抽屉上就按悬停离开的节奏收起。
		releaseNavHold() {
			if (!this.navHeld) return;
			this.navHeld = false;
			const hovered = this.navEl && typeof this.navEl.matches === "function" && this.navEl.matches(":hover");
			if (this.navOpen && !hovered) this.closeNavAfterHover();
		}

		syncNavToggle() {
			for (const [button, expanded] of [[this.navToggleEl, !this.navCollapsed], [this.navDrawerToggleEl, this.navOpen]]) {
				if (!button) continue;
				button.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("hub.navToggle"));
				button.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.navToggle"));
				button.setAttribute("aria-expanded", String(expanded));
			}
		}

		// 列表上方那条**只在多选时出现**：单选已经是点行直接进详情，常驻一条按钮既多一步、又在列表和
		// 表头之间横插一道；而多选面板（含「删除选中（N 篇）」）在单栏下没有它就真够不到。
		renderPaneJump() {
			if (!this.paneJumpEl) return;
			this.paneJumpEl.empty();
			const batch = this.isBatchMode();
			this.paneJumpEl.toggleClass("is-hidden", !batch);
			if (!batch) return;
			this.paneJumpEl.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.openBatchPane"));
			this.paneJumpEl.createSpan({
				cls: "recto-hub-pane-jump-label",
				text: __recto_ui_i18n.rectoUiText("hub.batchPaneJump", { count: this.selectedIds.size }),
			});
			__recto_ui_brand.setChromeIcon(this.paneJumpEl.createSpan(), "chevron-right");
		}

		// 详情栏顶部的返回。renderDetail 每次都会清空详情栏，所以它只能由 renderDetail 重建，
		// 不能在 onOpen 里建一次了事。
		renderPaneBack() {
			const back = this.detailEl.createEl("button", { cls: "recto-hub-pane-back" });
			__recto_ui_brand.setChromeIcon(back.createSpan(), "chevron-left");
			back.createSpan({ text: __recto_ui_i18n.rectoUiText("hub.backToList") });
			back.dataset.hubPane = "list";
		}

		setSelection(recordIds, currentId, options = {}) {
			this.closeFlagMenu();
			this.closeContextMenu();
			this.selectedIds = new Set(recordIds || []);
			if (currentId) this.selectedRecordId = currentId;
			if (options.anchor) this.anchorRecordId = options.anchor;
			this.syncRowSelectionClasses();
			this.renderDetail();
			this.renderPaneJump();
		}

		// recordId 来自 folderMap 的键，可能含任意字符；用遍历取行而不是拼属性选择器，
		// 免去转义问题，也不依赖 CSS.escape 这个全局。
		findRowEl(recordId) {
			for (const row of Array.from(this.listEl.children)) {
				if (row.dataset && row.dataset.hubRecord === recordId) return row;
			}
			return null;
		}

		// 选择变化只改 class，不重画列表：重画会丢滚动位置与已渲染的分块。
		syncRowSelectionClasses() {
			// 单选行与多选里的当前行 class 完全相同，朱批条要不要画只能由容器上的 is-multi 决定（T83-O）。
			this.listEl.toggleClass("is-multi", this.isBatchMode());
			for (const row of Array.from(this.listEl.children)) {
				if (!row.dataset || !row.dataset.hubRecord) continue;
				const id = row.dataset.hubRecord;
				row.toggleClass("is-active", id === this.selectedRecordId);
				row.toggleClass("is-selected", this.selectedIds.has(id));
				row.toggleClass("is-anchor", !!this.anchorRecordId && id === this.anchorRecordId);
			}
		}

		// 列头即排序入口：点同一列切正反序，点别的列换列并用该列的默认方向。
		// 标题列额外有「中/英」切换按钮（data-hub-title-mode），点击只切换显示模式、不触发排序。
		renderHead() {
			this.headEl.empty();
			for (const key of __recto_hub_model.HUB_SORT_KEYS) {
				const cell = this.headEl.createSpan({ cls: `recto-hub-head-cell recto-hub-col-${key}` });
				cell.dataset.hubSort = key;
				cell.setAttribute("role", "button");
				cell.setAttribute("tabindex", "0");
				cell.setAttribute("title", key === "year" ? __recto_ui_i18n.rectoUiText("hub.publicationDateHint")
					: __recto_ui_i18n.rectoUiText("hub.sortBy", { label: __recto_ui_i18n.rectoUiText(`hub.sort.${key}`) }));
				if (key !== "status") cell.createSpan({ text: __recto_ui_i18n.rectoUiText(`hub.sort.${key}`) });
				if (key === "title") {
					// 中/英切换：只有当前列表中有任何已译条目时才显示
					const hasTranslated = this.visible.some(entry => entry.titleTranslated);
					if (hasTranslated) {
						const modeBtn = cell.createSpan({
							cls: "recto-hub-title-mode",
							text: this.titleMode === "translated" ? "中" : "英",
						});
						modeBtn.dataset.hubTitleMode = "toggle";
						modeBtn.setAttribute("title", __recto_ui_i18n.rectoUiText(this.titleMode === "translated"
							? "hub.showOriginalTitle" : "hub.showTranslatedTitle"));
					}
				}
				const active = this.filters.sort === key;
				cell.toggleClass("is-active", active);
				if (active) {
					cell.createSpan({
						cls: "recto-hub-sort-arrow",
						text: this.filters.descending ? "▾" : "▴",
					});
				}
			}
			this.headEl.toggleClass("is-hidden", !this.visible.length);
		}

		getSelectedEntry() {
			return this.visible.find(entry => entry.recordId === this.selectedRecordId) || null;
		}

		// 裸 div/span 当按钮用时要补的两个属性。激活由 onOpen 里那圈 keydown 转发器统一接。
		markAsButton(el, label = "") {
			el.setAttribute("role", "button");
			el.setAttribute("tabindex", "0");
			if (label) el.setAttribute("aria-label", label);
			return el;
		}

		// T155：左栏的图标格（阅读状态、附加标记）。名称只进悬停提示与读屏标签，格里只有图标与计数。
		createNavChip(parent, label, count, icon, iconCls = "") {
			const chip = parent.createDiv({ cls: "recto-hub-nav-chip" });
			this.markAsButton(chip);
			chip.setAttribute("title", label);
			__recto_ui_brand.setChromeIcon(chip.createSpan({ cls: `recto-hub-nav-chip-icon ${iconCls}`.trim(), attr: { "aria-hidden": "true" } }), icon);
			chip.createSpan({ cls: "recto-hub-nav-count", attr: { "aria-hidden": "true" } });
			this.setNavChipCount(chip, count);
			return chip;
		}

		setNavChipCount(chip, count) {
			const value = Number(count) || 0;
			chip.querySelector(".recto-hub-nav-count").setText(String(value));
			chip.setAttribute("aria-label", `${chip.getAttribute("title")} ${value}`);
			chip.toggleClass("is-empty", !value);
		}

		// 快捷筛选与分类是两个独立维度（AND）：两处各自高亮，不再互相抹掉高亮。
		// 计数也跟着当前分类走——否则「测试集」里显示「正在读 12」，点进去 0 条，是同一个骗人问题。
		renderNav() {
			this.navEl.empty();
			const scoped = this.filters.collectionPath
				? this.entries.filter(entry => __recto_hub_model.hubEntryInCollection(entry, this.filters.collectionPath, this.filters.includeSubcollections))
				: this.entries;
			const summary = __recto_hub_model.summarizeHubEntries(scoped);
			// 这一列只管「这篇论文和我的关系」这一个维度，不混转换状态（T145 起转换状态不再提供筛选入口）。
			// **「最近」也是这一维**（T86-C）：正在读/已读/未读是手动标的，「最近」是插件自己记的
			// ——打开过、转换过、导进来过。四项互斥、各带计数，点击语义与其余三项完全一样。
			// 「最近」排在最前、带时钟图标、下面一条分隔线（T86-C 第四轮，用户拍板）。
			// **它和下面四行不是一种东西**：那四行是可以和分类叠加的筛选，它是一个独立分类模式
			// ——进它就清掉分类与转换筛选，点任何分类又会退出它。图标与分隔线就是在点破这件事，
			// 让人在点之前就有预感，而不是点完发现列表行为不一样。
			// T120：原「全部论文」行删掉——它只清阅读状态、不退出分类，名字与效果对不上。
			// 阅读状态改成再点一次取消；看全库由分类树的根「我的文库」负责。
			const quick = [
				{ label: __recto_ui_i18n.rectoUiText("hub.recent"), count: summary.recent, status: "recent", icon: "clock", separate: true,
					title: __recto_ui_i18n.rectoUiText("hub.recentHint") },
				{ label: __recto_ui_i18n.rectoUiText("hub.reading"), count: summary.reading, status: "reading", icon: __recto_settings_defaults.READING_STATUS_ICONS.reading },
				{ label: __recto_ui_i18n.rectoUiText("hub.read"), count: summary.read, status: "read", icon: __recto_settings_defaults.READING_STATUS_ICONS.read },
				{ label: __recto_ui_i18n.rectoUiText("hub.unread"), count: summary.unread, status: "unread", icon: __recto_settings_defaults.READING_STATUS_ICONS.unread },
			];
			// T155（用户拍板）：阅读状态与附加标记各压成一行图标格，顶部从 8 行缩到 3 行；名称在悬停提示与
			// 读屏标签里。「最近」仍是整行——它是独立分类模式，压成小格就看不出它和邻居不是一种东西。
			let statusChips = null;
			for (const item of quick) {
				if (!item.separate) {
					if (!statusChips) statusChips = this.navEl.createDiv({ cls: "recto-hub-nav-chips" });
					const chip = this.createNavChip(statusChips, item.label, item.count, item.icon, `recto-hub-status-icon is-${item.status}`);
					chip.dataset.hubStatus = item.status;
					chip.toggleClass("is-active", !this.pendingMode && this.filters.status === item.status);
					continue;
				}
				const row = this.navEl.createDiv({ cls: "recto-hub-nav-row" });
				row.dataset.hubStatus = item.status;
				this.markAsButton(row);
				row.toggleClass("is-active", !this.pendingMode && this.filters.status === item.status);
				row.toggleClass("is-standalone", !!item.separate);
				if (item.title) row.setAttribute("title", item.title);
				__recto_ui_brand.setChromeIcon(row.createSpan({ cls: "recto-hub-nav-icon", attr: { "aria-hidden": "true" } }), item.icon);
				row.createSpan({ cls: "recto-hub-nav-name", text: item.label });
				row.createSpan({ cls: "recto-hub-nav-count", text: String(item.count) });
			}
			// T155：附加标记（重点文献 / 待复现 / 写作引用 / 待核查）也是「我和这篇论文的关系」，同一点法
			// （再点一次取消），与分类、阅读状态是 AND。四格常驻：数到 0 的变淡但照样能点——按用到与否
			// 增减格子，换分类时整列会跳，也像是功能缺了几个（用户真机反馈）。
			const flagCounts = __recto_hub_model.countHubPaperFlags(scoped);
			const flagChips = this.navEl.createDiv({ cls: "recto-hub-nav-chips" });
			for (const flag of __recto_hub_model.HUB_PAPER_FLAGS) {
				const chip = this.createNavChip(flagChips, __recto_ui_i18n.rectoUiText(`hub.flag.${flag.id}`), flagCounts[flag.id], flag.icon);
				chip.dataset.hubFlag = flag.id;
				chip.toggleClass("is-active", !this.pendingMode && this.filters.flag === flag.id);
			}
			// T105-R：待补 PDF 不进左栏（它不是阅读状态筛选），入口是列表第一行的特殊条目。
			if (this.pendingMode && !this.getPaperIntakePendingCount()) {
				this.pendingMode = false;
				this.rootEl.toggleClass("is-pending-view", false);
				this.pendingEl.empty();
			}
			// T120：分类树的根「我的文库」（照 Zotero），点它即退出分类、看全库；计数是全库篇数。
			// 原「分类」标题上的「包含子分类」开关挪进它的右键菜单；新建顶层分类也在那里。
			const library = this.navEl.createDiv({ cls: "recto-hub-nav-row is-library" });
			library.dataset.hubLibrary = "";
			this.markAsButton(library);
			__recto_ui_brand.setChromeIcon(library.createSpan({ cls: "recto-hub-nav-icon", attr: { "aria-hidden": "true" } }), "library");
			library.createSpan({ cls: "recto-hub-nav-name", text: __recto_ui_i18n.rectoUiText("hub.myLibrary") });
			library.createSpan({ cls: "recto-hub-nav-count", text: String(this.entries.length) });
			this.renderNavTree(this.tree, 0);
			this.syncNavState();
		}

		// Patch the existing nodes so rapid toggles keep focus, scroll and CSS transitions.
		syncNavState() {
			const include = this.filters.includeSubcollections !== false;
			const summary = __recto_hub_model.summarizeHubEntries(this.entries.filter(entry =>
				__recto_hub_model.hubEntryInCollection(entry, this.filters.collectionPath, include)));
			for (const row of this.navEl.querySelectorAll("[data-hub-status], [data-hub-collection]")) {
				const status = row.dataset.hubStatus;
				row.toggleClass("is-active", !this.pendingMode && (status !== undefined ? this.filters.status === status : this.filters.collectionPath === row.dataset.hubCollection));
				const count = status !== undefined ? summary[status === "all" ? "total" : status]
					: row.dataset[include ? "hubTotalCount" : "hubDirectCount"];
				if (row.classList.contains("recto-hub-nav-chip")) this.setNavChipCount(row, count);
				else row.querySelector(".recto-hub-nav-count").setText(String(count));
			}
			const flagCounts = __recto_hub_model.countHubPaperFlags(this.entries.filter(entry =>
				__recto_hub_model.hubEntryInCollection(entry, this.filters.collectionPath, include)));
			for (const row of this.navEl.querySelectorAll("[data-hub-flag]")) {
				row.toggleClass("is-active", !this.pendingMode && this.filters.flag === row.dataset.hubFlag);
				this.setNavChipCount(row, flagCounts[row.dataset.hubFlag]);
			}
			// 「最近」是独立分类模式（进它会清掉分类），那时全库根不算选中。
			const library = this.navEl.querySelector("[data-hub-library]");
			if (library) {
				library.toggleClass("is-active", !this.pendingMode && !this.filters.collectionPath && this.filters.status !== "recent");
				library.querySelector(".recto-hub-nav-count").setText(String(this.entries.length));
			}
		}

		toggleIncludeSubcollections() {
			this.filters.includeSubcollections = this.filters.includeSubcollections === false;
			this.syncNavState();
			this.applyFilters({ preserveDetail: true, preserveScroll: true });
		}

		// 生效中的筛选逐条列出、逐条可清；分类与阅读状态同时生效时用「×」连起来，明确是且的关系。
		renderCrumbs() {
			this.crumbsEl.empty();
			const crumbs = __recto_hub_progress.describeHubFilterCrumbs(this.filters);
			this.crumbsEl.toggleClass("is-hidden", !crumbs.length);
			if (!crumbs.length) return;
			this.crumbsEl.createSpan({ cls: "recto-hub-crumb-label", text: __recto_ui_i18n.rectoUiText("hub.filters") });
			crumbs.forEach((crumb, index) => {
				if (index > 0) this.crumbsEl.createSpan({ cls: "recto-hub-crumb-join", text: "×" });
				const label = crumb.key === "status" ? __recto_ui_i18n.rectoUiText(`hub.${this.filters.status}`)
					: crumb.key === "conversion" ? __recto_ui_i18n.rectoUiText(`hub.conversion.${this.filters.conversion}`) : crumb.label;
				// 文字单独一格省略，关闭按钮不随长路径一起被截掉。
				const el = this.crumbsEl.createSpan({ cls: "recto-hub-crumb", attr: { title: label } });
				el.createSpan({ cls: "recto-hub-crumb-text", text: label });
				const close = el.createSpan({ cls: "recto-hub-crumb-close", text: "×" });
				close.dataset.hubCrumbClear = crumb.key;
				close.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.clearFilter", { label }));
				this.markAsButton(close, __recto_ui_i18n.rectoUiText("hub.clearFilter", { label }));
			});
			const clearAll = this.crumbsEl.createSpan({ cls: "recto-hub-crumb-clear", text: __recto_ui_i18n.rectoUiText("hub.clearAll") });
			clearAll.dataset.hubCrumbClear = "all";
			this.markAsButton(clearAll);
		}

		// `scope`（T86-B）= 清掉搜索词**以外**的三个条件，用于空态那句「全部论文中另有 N 篇」。
		// 它不是面包屑上的键，面包屑仍然逐条各清各的。
		clearHubFilter(key) {
			const scope = key === "all" || key === "scope";
			if (key === "status" || scope) this.filters.status = "all";
			if (key === "conversion" || scope) this.filters.conversion = "all";
			if (key === "flag" || scope) this.filters.flag = "";
			if (key === "collection" || scope) this.filters.collectionPath = "";
			if (key === "query" || key === "all") {
				this.filters.query = "";
				if (this.searchInput) this.searchInput.value = "";
			}
			this.renderNav();
			this.applyFilters();
		}

		handleCrumbClick(event) {
			const target = event.target && event.target.closest ? event.target.closest("[data-hub-crumb-clear]") : null;
			if (!target) return;
			this.clearHubFilter(target.dataset.hubCrumbClear);
		}

		renderNavTree(nodes, depth, container = this.navEl) {
			for (const node of nodes) {
				const branch = container.createDiv({ cls: "recto-hub-nav-branch" });
				const row = branch.createDiv({ cls: `recto-hub-nav-row ${depth ? "is-nested" : "is-root"}` });
				row.dataset.hubCollection = node.path;
				row.dataset.hubTotalCount = String(node.count);
				row.dataset.hubDirectCount = String(node.items.length);
				row.style.setProperty("--rc-nav-depth", String(depth));
				row.toggleClass("is-active", !this.pendingMode && this.filters.collectionPath === node.path);
				const collapsed = this.collapsedPaths.has(node.path);
				this.markAsButton(row);
				// 每一层都带文件夹图标（T106-S）；有子分类的图标兼作折叠开关。T109：收起时画成叠层文件夹，
				// 展开时前盖向前倒下（见 HUB_NAV_FOLDER_ART）。
				const toggle = row.createSpan({ cls: "recto-hub-nav-folder" });
				if (node.children.length) {
					toggle.addClass("is-toggle");
					__recto_ui_brand.buildHubNavFolderArt(toggle, { stacked: true, expanded: !collapsed });
					toggle.dataset.hubToggle = node.path;
					toggle.dataset.hubCollectionName = node.name;
					toggle.setAttribute("aria-expanded", String(!collapsed));
					this.markAsButton(toggle, __recto_ui_i18n.rectoUiText(collapsed ? "hub.expandCollection" : "hub.collapseCollection", { name: node.name }));
				} else {
					toggle.setAttribute("aria-hidden", "true");
					__recto_ui_brand.buildHubNavFolderArt(toggle);
				}
				row.createSpan({ cls: "recto-hub-nav-name", text: node.name });
				row.createSpan({ cls: "recto-hub-nav-count", text: String(this.filters.includeSubcollections !== false ? node.count : node.items.length) });
				if (node.children.length) {
					const children = branch.createDiv({ cls: "recto-hub-nav-children" });
					children.toggleClass("is-collapsed", collapsed);
					children.inert = collapsed;
					this.renderNavTree(node.children, depth + 1, children.createDiv({ cls: "recto-hub-nav-children-inner" }));
				}
			}
		}

		renderList() {
			this.closeFlagMenu();
			this.listEl.empty();
			// 列头是 listEl 的孩子，empty() 会把它一起摘掉；元素本身还在（内容由 renderHead 填好），
			// 重新挂回去即可。**必须排在所有分支之前**——空态那两条会提前 return。
			this.listEl.appendChild(this.headEl);
			this.renderPendingRow();
			this.listEl.scrollTop = 0;
			this.listEl.toggleClass("is-multi", this.isBatchMode());
			this.renderedCount = 0;
		if (this.loadError) {
			const box = this.listEl.createDiv({ cls: "recto-hub-error" });
			__recto_ui_brand.setChromeIcon(box.createSpan({ cls: "rc-icon" }), "triangle-alert");
			box.createSpan({ text: __recto_ui_i18n.rectoUiText("hub.loadFailed", { error: this.loadError }) });
			return;
		}
			// T85-D：设置里的论文库文件夹指错了（多半是在 Obsidian 外面改的名——那种改法只发
			// create + delete，插件收不到 rename，`trackBaseFolderRename` 跟不上）。记录还在、
			// 文件却一个都不在那儿；不说破的话 Hub 看起来就是「论文全没了」。
			// 不 return：底下该画的照画，这只是顶上一条横幅。
			const mismatch = typeof this.plugin.getBaseFolderMismatch === "function"
				? this.plugin.getBaseFolderMismatch()
				: null;
			if (mismatch) {
				const box = this.listEl.createDiv({ cls: "recto-hub-error" });
				__recto_ui_brand.setChromeIcon(box.createSpan({ cls: "rc-icon" }), "triangle-alert");
				box.createSpan({ text: __recto_library_setup.describeBaseFolderMismatchText(mismatch) });
			}
			if (!this.entries.length) {
				const empty = this.listEl.createDiv({ cls: "recto-hub-empty" });
				empty.createDiv({ text: __recto_ui_i18n.rectoUiText("hub.noPapers") });
				empty.createDiv({ text: __recto_ui_i18n.rectoUiText("hub.importHint") });
				// 光说「运行一键导入」而不给按钮，用户得自己去设置页找——旁边那个「没有匹配的论文」
				// 空态早就有按钮了，同一个位置两种待遇。
				const importBtn = empty.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText("command.importZotero") });
				importBtn.dataset.hubEmptyImport = "1";
				const intakeBtn = empty.createEl("button", { text: __recto_ui_i18n.rectoUiText("paperIntake.open") });
				intakeBtn.dataset.hubEmptyIntake = "1";
				return;
			}
			if (!this.visible.length) {
				const empty = this.listEl.createDiv({ cls: "recto-hub-empty" });
				// 「最近」对**每一个人**第一次打开都是空的（T86-C：两个轴都是这一版才开始记，
				// 而且明确不给存量回填）。落到下面那句「当前筛选条件下没有匹配」会让人以为坏了，
				// 所以这一档单独说实话。只在没叠别的条件时说——叠了分类还空，那是筛出来的空。
				const bareRecent = this.filters.status === "recent"
					&& !this.filters.collectionPath && !String(this.filters.query || "").trim()
					&& this.filters.conversion === "all";
				if (bareRecent) {
					empty.createDiv({ text: __recto_ui_i18n.rectoUiText("hub.noRecent") });
					empty.createDiv({ text: __recto_ui_i18n.rectoUiText("hub.recentHintEmpty") });
					return;
				}
				empty.createDiv({ text: __recto_ui_i18n.rectoUiText("hub.noMatches") });
				// T86-B：四个筛选条件是 AND，所以搜索词经常是被分类或状态挡住的，而空态原来只说
				// 「没有匹配」，不告诉用户别处其实有。另外那个「清除筛选」清的是全部，连搜索词一起
				// 清掉——用户敲的字得重打。所以主按钮改成「只清其余条件、留着搜索词」。
				const elsewhere = __recto_hub_model.countHubEntriesMatchingQueryOnly(this.entries, this.filters);
				if (elsewhere) {
					const term = String(this.filters.query || "").trim();
					empty.createDiv({ text: __recto_ui_i18n.rectoUiText("hub.matchesElsewhere", { count: elsewhere, query: term }) });
				}
				const actions = empty.createDiv({ cls: "recto-hub-empty-actions" });
				if (elsewhere) {
					const scope = actions.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText("hub.searchAll") });
					scope.dataset.hubClearFilters = "scope";
					scope.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.searchAllHint"));
				}
				// 有「在全部论文中搜索」时它才是主按钮，否则「清除全部筛选」自己是主按钮。
				const clear = actions.createEl("button", { text: __recto_ui_i18n.rectoUiText("hub.clearFilters") });
				if (!elsewhere) clear.addClass("mod-cta");
				clear.dataset.hubClearFilters = "all";
				return;
			}
			this.appendListChunk();
		}

		appendListChunk() {
			const next = this.visible.slice(this.renderedCount, this.renderedCount + __recto_hub_pane.HUB_LIST_CHUNK);
			for (const entry of next) this.renderRow(entry);
			this.renderedCount += next.length;
		}

		// 表格分栏（T69 方案 C）：状态 / 标题 / 作者 / 期刊 / 年份 五列对齐，一条一行。
		// 标题默认显示原文，可在列头切换为译文（titleMode）。
		renderRow(entry) {
			const unconverted = entry.conversionStatus !== "converted";
			const row = this.listEl.createDiv({ cls: "recto-hub-row" });
			row.dataset.hubRecord = entry.recordId;
			row.dataset.rectoRecordId = entry.recordId;
			row.dataset.rectoReadingStatus = entry.readingStatus;
			row.dataset.rectoConversionStatus = unconverted ? "unconverted" : "converted";
			row.draggable = true;
			row.toggleClass("is-active", entry.recordId === this.selectedRecordId);
			row.toggleClass("is-selected", this.selectedIds.has(entry.recordId));
			// Shift 范围选的锚点此前只活在逻辑里，界面上零表达——用户按住 Shift 点下去才知道
			// 范围是从哪一行起算的。只在多选时显示（单选时锚点没有意义）。
			row.toggleClass("is-anchor", !!this.anchorRecordId && entry.recordId === this.anchorRecordId);
			row.toggleClass("is-unconverted", unconverted);
			const status = row.createSpan({
				cls: `recto-hub-dot is-${entry.readingStatus}`,
				attr: { role: "button", tabindex: "0", "aria-label": __recto_ui_i18n.rectoUiText(`hub.${entry.readingStatus}`) },
			});
			status.dataset.hubStatusToggle = entry.recordId;
			status.setAttribute("aria-busy", String(!!this.pendingStatusIds?.has(entry.recordId)));
			status.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.statusToggle", { status: __recto_ui_i18n.rectoUiText(`hub.${entry.readingStatus}`) }));
			const title = row.createSpan({ cls: "recto-hub-col-title" });
			this.fillRowTitle(title, entry);
			this.renderMatchedText(row.createSpan({ cls: "recto-hub-col-author" }), __recto_hub_model.formatHubAuthors(entry.authors));
			this.renderMatchedText(row.createSpan({ cls: "recto-hub-col-venue" }), entry.venue);
			// 年份也进 hubEntryMatchesQuery 的 haystack：搜「2023」时这一行是被它筛进来的，
			// 却是全行唯一不打底纹的一格，看起来就像「凭空混进来一条」。
			this.renderMatchedText(row.createSpan({ cls: "recto-hub-col-year", attr: { title: __recto_ui_i18n.rectoUiText("hub.publicationDateHint") } }), entry.publicationDate);
		}

		// 搜索命中打底纹：筛进来了却看不出命中在哪，用户还得自己找一遍。
		renderMatchedText(el, text) {
			el.empty();
			for (const part of __recto_hub_progress.splitHubQueryMatches(text, this.filters.query)) {
				if (!part.text) continue;
				if (part.match) el.createSpan({ cls: "recto-hub-match", text: part.text });
				else el.appendText(part.text);
			}
		}

		// 标题单独抽出来：中/英切换只重写这一格，不重画列表，滚动位置与已渲染分块都保住。
		fillRowTitle(el, entry) {
			const unconverted = entry.conversionStatus !== "converted";
			const displayTitle = (this.titleMode === "translated" && entry.titleTranslated)
				? entry.titleTranslated
				: entry.titleOriginal;
			el.empty();
			this.renderMatchedText(el.createSpan({ cls: "recto-hub-title-text" }), __recto_hub_model.localizeHubTitle(displayTitle));
			this.syncRowPaperFlags(el, entry);
			el.setAttribute("title", unconverted
				? __recto_ui_i18n.rectoUiText("hub.unconvertedTitle", { title: __recto_hub_model.localizeHubTitle(displayTitle) })
				: (entry.titleTranslated
					? `${__recto_hub_model.localizeHubTitle(entry.titleOriginal)}\n${entry.titleTranslated}`
					: __recto_hub_model.localizeHubTitle(displayTitle)));
		}

		syncRowPaperFlags(el, entry) {
			const flags = __recto_hub_model.normalizeHubPaperFlags(entry.paperFlags);
			let marks = el.querySelector(".recto-hub-paper-flags");
			if (!marks) {
				marks = el.createSpan({ cls: "recto-hub-paper-flags" });
				const add = marks.createEl("button", { cls: "recto-hub-flag-add", attr: { type: "button", "aria-label": __recto_ui_i18n.rectoUiText("hub.flags.add"), title: __recto_ui_i18n.rectoUiText("hub.flags.add"), "aria-haspopup": "dialog", "aria-expanded": "false" } });
				__recto_ui_brand.setChromeIcon(add, "plus");
				add.addEventListener("click", event => { event.stopPropagation(); this.openFlagMenu(entry.recordId, add); });
				marks.addEventListener("dblclick", event => event.stopPropagation());
				marks.addEventListener("keydown", event => {
					event.stopPropagation(); // native button Enter/Space must never reach paper opening/list navigation
					if (event.target === add && ["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); this.openFlagMenu(entry.recordId, add); }
				});
			}
			const add = marks.querySelector(".recto-hub-flag-add");
			for (const button of marks.querySelectorAll("[data-paper-flag]")) {
				if (!flags.includes(button.dataset.paperFlag)) button.remove();
			}
			let previous = null;
			for (const flag of __recto_hub_model.HUB_PAPER_FLAGS.filter(item => flags.includes(item.id))) {
				let icon = marks.querySelector(`[data-paper-flag="${flag.id}"]`);
				if (!icon) {
					const label = __recto_ui_i18n.rectoUiText("hub.flags.remove", { label: __recto_ui_i18n.rectoUiText(`hub.flag.${flag.id}`) });
					icon = marks.createEl("button", { cls: "recto-hub-paper-flag", attr: { type: "button", "aria-label": label, title: label, "data-paper-flag": flag.id } });
					__recto_ui_brand.setChromeIcon(icon, flag.icon);
					icon.addEventListener("click", event => { event.stopPropagation(); void this.runInlinePaperFlagAction(entry.recordId, flag.id, false, icon); });
				}
				const next = previous ? previous.nextElementSibling : marks.firstElementChild;
				if (icon !== next) marks.insertBefore(icon, next || add);
				previous = icon;
			}
			const busy = !!this.plugin.hubContextActionLocks?.has(`flags:${entry.recordId}`);
			marks.setAttribute("aria-busy", String(busy));
			for (const button of marks.querySelectorAll("button")) button.setAttribute("aria-disabled", String(busy));
		}

		updateRowTitles() {
			this.closeFlagMenu();
			for (const row of Array.from(this.listEl.children)) {
				if (!row.dataset || !row.dataset.hubRecord) continue;
				const entry = this.visible.find(item => item.recordId === row.dataset.hubRecord);
				const cell = row.querySelector(".recto-hub-col-title");
				if (entry && cell) this.fillRowTitle(cell, entry);
			}
		}

		renderDetail() {
			// Preserve the actual editing node and IME/caret during background reloads.
			if (this.noteEditor && this.noteEditor.editing && !this.isBatchMode()
				&& this.noteEditor.recordId === this.selectedRecordId) return;
			this.finishHubNote();
			this.closeReadMenu();
			this.detailEl.empty();
			delete this.detailEl.dataset.rectoRecordId;
			this.publishSelection();
			// 所有分支（多选面板、空态、单篇）都要有返回按钮，所以排在分流之前。
			this.renderPaneBack();
			if (this.isBatchMode()) {
				this.renderBatchDetail();
				return;
			}
			const entry = this.getSelectedEntry();
			if (entry) this.detailEl.dataset.rectoRecordId = entry.recordId;
			if (!entry) {
				this.detailEl.createDiv({ cls: "recto-hub-empty", text: __recto_ui_i18n.rectoUiText("hub.choosePaper") });
				return;
			}
			this.detailEl.createEl("h3", { text: __recto_hub_model.localizeHubTitle(entry.titleOriginal) });
			if (entry.titleTranslated) {
				this.detailEl.createDiv({ cls: "recto-hub-detail-sub", text: entry.titleTranslated });
			}
			// T178：标题与信息区之间只留一条细分隔线（去掉 T175 的「论文信息」小节标题，键名已说明这一块是什么）；名称留给读屏。
			this.detailEl.createDiv({ cls: "recto-hub-detail-divider", attr: { "aria-hidden": "true" } });
			const kv = this.detailEl.createDiv({ cls: "recto-hub-detail-kv", attr: { role: "group", "aria-label": __recto_ui_i18n.rectoUiText("hub.paperInfo") } });
			const addRow = (key, value) => {
				if (!value) return;
				kv.createSpan({ cls: "recto-hub-detail-key", text: key });
				kv.createSpan({ text: value });
			};
			this.renderAuthorRow(kv, entry);
			addRow(__recto_ui_i18n.rectoUiText("hub.source"), [entry.venue, entry.publicationDate].filter(Boolean).join(" · "));
			for (const kind of ["doi", "url"]) {
				const identifier = __recto_hub_progress.describeHubIdentifier(kind, kind === "doi" ? entry.doi : entry.url);
				if (!identifier) continue;
				kv.createSpan({ cls: "recto-hub-detail-key", text: kind === "doi" ? "DOI" : __recto_ui_i18n.rectoUiText("hub.url") });
				const cell = kv.createSpan({ cls: "recto-hub-detail-link" });
				const link = cell.createSpan({ cls: "recto-hub-detail-link-text", text: identifier.text });
				if (identifier.url) {
					link.dataset.hubOpenUrl = identifier.url;
					link.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.openUrl", { url: identifier.url }));
				}
			}
			this.renderCitationCheckRow(kv, entry);
			this.renderCollectionRow(kv, entry);
			// T83-O：状态行只说「读到哪 + 转没转」。译文完整度与未识别符号计数都撤了——
			// 中文源论文的正文就写在 ch-<stem>.md，Hub 判「有没有译文」看的正是这个路径，
			// 于是中文论文一律被判成「有译文（完整度未知）」，那条提示对它们永远是假的。
			kv.createSpan({ cls: "recto-hub-detail-key", text: __recto_ui_i18n.rectoUiText("hub.status") });
			const statusCell = kv.createSpan({ cls: "recto-hub-detail-status" });
			__recto_ui_brand.setChromeIcon(statusCell.createSpan({ cls: `recto-hub-status-icon is-${entry.readingStatus}`, attr: { "aria-hidden": "true" } }),
				__recto_settings_defaults.READING_STATUS_ICONS[entry.readingStatus]);
			statusCell.createSpan({ text: [
				__recto_ui_i18n.rectoUiText(`hub.${entry.readingStatus}`),
				entry.conversionStatus === "converted" ? __recto_ui_i18n.rectoUiText("hub.conversion.converted") : __recto_ui_i18n.rectoUiText("hub.notConverted"),
			].join(" · ") });
			// T86-C：「最近」排序看不见依据，这一行就是那个依据。没有任何时间戳的存量论文不显示这行
			// ——写「未知」等于给每一篇旧论文加一行噪音，而它们本来就该沉在列表最后。
			const activity = __recto_hub_model.describeHubActivity(entry, Date.now());
			if (activity) addRow(__recto_ui_i18n.rectoUiText("hub.recent"), activity);
			if (entry.abstract) this.renderAbstractRow(kv, entry.abstract);
			if (entry.summaryBrief) this.detailEl.createDiv({ cls: "recto-hub-detail-brief", text: entry.summaryBrief });
			this.renderHubNote(entry);
			this.renderProcessActions(this.detailEl, [entry]);
			this.renderOpenActions(entry);
			this.renderExtensionSections(entry);
		}

		renderHubNote(entry) {
			const store = this.plugin.getHubNotesStore();
			const value = store.get(entry.recordId);
			const section = this.detailEl.createEl("section", { cls: "recto-hub-note" });
			section.createDiv({ cls: "recto-hub-note-heading" }).createSpan({ text: __recto_ui_i18n.rectoUiText("hub.quickNote") });
			const input = section.createDiv({ cls: "recto-hub-note-input", text: value.notes,
				attr: { contenteditable: "plaintext-only", role: "textbox", "aria-label": __recto_ui_i18n.rectoUiText("hub.quickNote"), "aria-multiline": "true", "data-placeholder": __recto_ui_i18n.rectoUiText("hub.notePlaceholder") } });
			input.spellcheck = false;
			const status = section.createDiv({ cls: "recto-hub-note-status", attr: { "aria-live": "polite" } });
			const editor = { recordId: entry.recordId, input, status, editing: false, composing: false, base: value.notes };
			this.noteEditor = editor;
			const update = () => {
				if (this.noteEditor !== editor) return;
				const text = input.innerText.replace(/\r\n/g, "\n");
				input.dataset.empty = String(!text.trim());
				store.update(entry.recordId, text, editor.composing, editor.base);
				editor.base = text;
			};
			input.addEventListener("focus", () => {
				for (const other of this.plugin.getOpenHubViews()) {
					if (other !== this && other.noteEditor && other.noteEditor.recordId === entry.recordId && other.noteEditor.editing) other.noteEditor.input.blur();
				}
				editor.editing = true;
			});
			input.addEventListener("input", update);
			input.addEventListener("compositionstart", () => { editor.composing = true; store.cancelTimer(entry.recordId); });
			input.addEventListener("compositionend", () => { editor.composing = false; update(); });
			input.addEventListener("keydown", event => {
				event.stopPropagation();
				if (event.key === "Escape" && !event.isComposing && !editor.composing && event.keyCode !== 229) {
					event.preventDefault(); input.blur();
				}
			});
			input.addEventListener("blur", () => {
				if (this.noteEditor !== editor) return;
				editor.editing = false;
				if (!input.innerText.trim()) { input.empty(); update(); }
				store.flush(entry.recordId);
				this.refreshHubNote(entry.recordId);
			});
			this.refreshHubNote(entry.recordId);
		}

		finishHubNote() {
			const editor = this.noteEditor;
			if (!editor) return;
			this.noteEditor = null;
			this.plugin.getHubNotesStore().flush(editor.recordId);
		}

		refreshHubNote(recordId) {
			const store = this.plugin.getHubNotesStore();
			const value = store.get(recordId);
			const entry = this.entries.find(item => item.recordId === recordId);
			if (entry) entry.notes = value.notes;
			const editor = this.noteEditor;
			if (!editor || editor.recordId !== recordId) return;
			if (!editor.editing) {
				if (editor.input.innerText !== value.notes) editor.input.setText(value.notes);
				editor.base = value.notes;
			}
			editor.input.dataset.empty = String(!value.notes.trim());
			editor.input.setAttribute("contenteditable", value.error === "read" ? "false" : "plaintext-only");
			// Keep a displayed retry button alive through blur/flush so its first click can complete.
			if (value.status === "error" && editor.status.dataset.error === value.error && editor.status.hasChildNodes()) return;
			editor.status.dataset.error = value.error;
			editor.status.empty();
			if (value.status !== "error") return;
			editor.status.appendText(__recto_ui_i18n.rectoUiText(value.error === "conflict" ? "hub.noteConflict"
				: value.error === "read" ? "hub.noteReadFailed" : "hub.noteSaveFailed"));
			const retry = editor.status.createEl("button", { text: __recto_ui_i18n.rectoUiText(value.error === "conflict" ? "hub.saveMyNote" : "hub.retry") });
			retry.addEventListener("click", () => {
				store.get(recordId, true);
				store.flush(recordId, value.error === "conflict");
				this.refreshHubNote(recordId);
			});
		}

		// T88-B: only replace this action block when selecting a reading preference; preserve Note.
		renderOpenActions(entry, existing = null) {
			this.closeReadMenu();
			const hasAnything = entry.translationPath || entry.sourcePath || entry.summaryPath || entry.pdfPath;
			if (!hasAnything) {
				this.detailEl.createDiv({ cls: "recto-hub-empty", text: __recto_ui_i18n.rectoUiText("hub.noOpenFile") });
			}
			const actions = existing || this.detailEl.createDiv({ cls: "recto-hub-detail-actions" });
			actions.empty();
			const state = __recto_ui_brand.resolveHubReadActions(entry, this.plugin.settings.hubReadAction);
			if (state.primary) {
				const split = actions.createDiv({ cls: "recto-hub-read-split" });
				const primary = split.createEl("button", { cls: "mod-cta recto-hub-read-primary" });
				__recto_ui_brand.setChromeIcon(primary.createSpan({ cls: "rc-icon" }), __recto_ui_brand.HUB_READ_ICONS[state.primary]);
				const label = __recto_ui_i18n.rectoUiText(`hub.read.${state.primary}`);
				primary.createSpan({ cls: "recto-hub-read-label", text: label });
				primary.dataset.hubAction = state.primary;
				__recto_ui_brand.markHubDragFile(primary, entry[`${state.primary}Path`]);
				primary.setAttribute("title", label);
				primary.setAttribute("aria-label", label);
				const toggle = split.createEl("button", { cls: "mod-cta recto-hub-read-toggle", attr: { "aria-label": __recto_ui_i18n.rectoUiText("hub.chooseReadAction"), "aria-haspopup": "menu", "aria-expanded": "false", title: __recto_ui_i18n.rectoUiText("hub.chooseReadAction") } });
				__recto_ui_brand.setChromeIcon(toggle.createSpan({ cls: "rc-icon" }), "chevron-down");
				toggle.addEventListener("click", () => {
					if (this.readMenuCleanup) this.closeReadMenu();
					else this.openReadMenu(entry, state, actions, split, toggle);
				});
				toggle.addEventListener("keydown", event => {
					if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
					event.preventDefault(); event.stopPropagation();
					if (!this.readMenuCleanup) this.openReadMenu(entry, state, actions, split, toggle);
				});
			}
			this.renderPaperNoteActions(entry, actions.createDiv({ cls: "recto-hub-paper-note-actions" }));
			const icons = actions.createDiv({ cls: "recto-hub-detail-icons" });
			const addIcon = (action, iconName, title, enabled) => {
				if (!enabled) return;
				const button = icons.createEl("button");
				__recto_ui_brand.setChromeIcon(button.createSpan({ cls: "rc-icon" }), iconName);
				button.dataset.hubAction = action;
				button.setAttribute("title", title);
				button.setAttribute("aria-label", title);
				if (__recto_ui_brand.HUB_READ_ACTIONS.includes(action) || action === "summary") __recto_ui_brand.markHubDragFile(button, entry[`${action}Path`]);
			};
			const separator = () => { if (icons.children.length) icons.createSpan({ cls: "recto-hub-action-separator", attr: { "aria-hidden": "true" } }); };
			for (const action of state.secondary) addIcon(action, __recto_ui_brand.HUB_READ_ICONS[action], __recto_ui_i18n.rectoUiText(`hub.read.${action}`), true);
			addIcon("summary", "list-filter", __recto_ui_i18n.rectoUiText("hub.openSummary"), !!entry.summaryPath);
			if (entry.translationPath && (entry.sourcePath || entry.pdfPath)) separator();
			addIcon("dual-pane", "columns-2", __recto_ui_i18n.rectoUiText("hub.dualPane"), !!(entry.translationPath && entry.sourcePath));
			addIcon("pdf-compare", "recto-pdf-compare", __recto_ui_i18n.rectoUiText("hub.pdfCompare"), !!(entry.translationPath && entry.pdfPath));
			separator();
			// T129：点一下按默认格式复制参考文献，右键选其他格式与导出。
			const cite = icons.createEl("button");
			__recto_ui_brand.setChromeIcon(cite.createSpan({ cls: "rc-icon" }), "quote");
			cite.dataset.hubCite = entry.recordId;
			const citeTitle = __recto_ui_i18n.rectoUiText("hub.copyCitation", { style: __recto_ui_i18n.rectoUiText(`hub.cite.${__recto_library_citations.resolvePaperCitationStyle(this.plugin.settings?.citationStyle, __recto_ui_i18n.activeRectoUiLocale)}`) });
			cite.setAttribute("title", citeTitle);
			cite.setAttribute("aria-label", citeTitle);
			cite.setAttribute("aria-haspopup", "menu");
			this.renderDeleteIcon(icons);
		}

		getPaperNoteOutlinePreview(entry) {
			const key = JSON.stringify([entry.recordId, entry.sourcePath, entry.translationPath, this.plugin.settings.baseFolder,
				this.plugin.settings.documentLanguages?.translationTarget, this.plugin.settings.backendTranslationTargetLanguage, __recto_ui_i18n.activeRectoUiLocale]);
			if (this.paperNoteOutlinePreview?.key !== key) this.paperNoteOutlinePreview = { key, result: null, promise: null };
			return this.paperNoteOutlinePreview;
		}

		readPaperNoteOutlinePreview(entry) {
			const preview = this.getPaperNoteOutlinePreview(entry);
			if (!preview.promise) preview.promise = this.plugin.readPaperNoteOutline(entry.recordId).then(result => {
				preview.result = result; return result;
			}, () => {
				preview.failed = true;
				preview.result = { content: "", description: __recto_ui_i18n.rectoUiText("hub.paperNote.readFailed") };
				return preview.result;
			});
			return preview.promise;
		}

		renderPaperNoteActions(entry, container) {
			// Keep controls alive while changing style; text updates must not rebuild or fade the button.
			if (typeof this.plugin.getPaperNotePath !== "function") return;
			let path;
			try { path = this.plugin.getPaperNotePath(entry.recordId); } catch { container.empty(); return; }
			const exists = !!this.plugin.app.vault.getAbstractFileByPath(path);
			const busy = !!(this.plugin.paperNotePromises?.has(entry.recordId) || this.plugin.settings.paperReimport?.recordId === entry.recordId);
			const style = this.plugin.getPaperNoteStyle();
			let controls = container.rectoNoteControls;
			if (!controls || controls.recordId !== entry.recordId || controls.path !== path || !container.contains(controls.split)) {
				container.empty();
				const split = container.createDiv({ cls: "recto-hub-note-split" });
				const primary = split.createEl("button", { cls: "recto-hub-note-primary" });
				const icon = primary.createSpan({ cls: "rc-icon" }), text = primary.createSpan();
				primary.addEventListener("click", () => { void this.runPaperNoteAction(entry); });
				controls = container.rectoNoteControls = { recordId: entry.recordId, path, split, primary, icon, text, revision: 0 };
			}
			const { split, primary } = controls, revision = ++controls.revision;
			split.toggleClass("has-note", exists);
			__recto_ui_brand.markHubDragFile(primary, exists ? path : "");
			const label = __recto_ui_i18n.rectoUiText(exists ? "hub.paperNote.open" : style === "outline" ? "hub.paperNote.createOutline" : "hub.paperNote.createBlank");
			if (controls.text.textContent !== label) controls.text.setText(label);
			primary.setAttribute("aria-label", label);
			if (controls.exists !== exists) {
				__recto_ui_brand.setChromeIcon(controls.icon, exists ? "square-pen" : "plus"); controls.exists = exists;
			}
			const setAvailability = result => {
				if (!split.isConnected || controls.revision !== revision) return;
				const unavailable = !exists && style === "outline" && !result?.content;
				const disabled = busy || unavailable;
				if (primary.disabled !== disabled) primary.disabled = disabled;
				primary.title = unavailable ? result?.description || __recto_ui_i18n.rectoUiText("hub.paperNote.loading") : label;
			};
			if (exists) {
				controls.toggle?.remove(); controls.toggle = null; setAvailability(null); return;
			}
			if (!controls.toggle) {
				const toggle = controls.toggle = split.createEl("button", { cls: "recto-hub-note-toggle",
					attr: { title: __recto_ui_i18n.rectoUiText("hub.paperNote.choose"), "aria-label": __recto_ui_i18n.rectoUiText("hub.paperNote.choose"), "aria-haspopup": "menu", "aria-expanded": "false" } });
				__recto_ui_brand.setChromeIcon(toggle.createSpan({ cls: "rc-icon" }), "chevron-down");
				toggle.addEventListener("click", () => {
					if (this.readMenuCleanup) this.closeReadMenu();
					else void this.openPaperNoteMenu(entry, toggle);
				});
				toggle.addEventListener("keydown", event => {
					if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
					event.preventDefault(); event.stopPropagation(); void this.openPaperNoteMenu(entry, toggle);
				});
			}
			if (controls.toggle.disabled !== busy) controls.toggle.disabled = busy;
			const preview = this.getPaperNoteOutlinePreview(entry);
			setAvailability(preview.result);
			if (style === "outline" && !busy && !preview.result) void this.readPaperNoteOutlinePreview(entry).then(setAvailability);
		}

		refreshPaperNoteActions(options = {}) {
			if (options.invalidateOutline) this.paperNoteOutlinePreview = null;
			const container = this.detailEl?.querySelector(".recto-hub-paper-note-actions");
			const entry = this.getSelectedEntry();
			if (!container || !entry) return;
			this.closeReadMenu();
			this.renderPaperNoteActions(entry, container);
		}

		async runPaperNoteAction(entry, style) {
			this.closeReadMenu();
			try {
				// A click during preference persistence waits without visually disabling the button.
				if (this.plugin.paperNoteStyleSavePromise) await this.plugin.paperNoteStyleSavePromise;
				const opening = this.plugin.openPaperNote(entry.recordId, style);
				this.refreshPaperNoteActions();
				await opening;
			} catch (error) {
				__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("hub.paperNote.failed")), { tone: "error" });
			} finally { this.refreshPaperNoteActions(); }
		}

		async openPaperNoteMenu(entry, toggle) {
			const preference = this.plugin.getPaperNoteStyle();
			if (this.getPaperNoteOutlinePreview(entry).failed) this.paperNoteOutlinePreview = null;
			const preview = this.getPaperNoteOutlinePreview(entry);
			const picker = this.openActionMenu(toggle, __recto_ui_i18n.rectoUiText("hub.paperNote.choose"), [
				{ id: "blank", icon: "file", label: __recto_ui_i18n.rectoUiText("hub.paperNote.blank"), selected: preference === "blank" },
				{ id: "outline", icon: "list-tree", label: __recto_ui_i18n.rectoUiText("hub.paperNote.outline"), selected: preference === "outline",
					disabled: !preview.result?.content, description: preview.result?.description || __recto_ui_i18n.rectoUiText("hub.paperNote.loading") },
			], async style => {
				try { await this.plugin.setPaperNoteStyle(style); }
				catch { __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.paperNote.preferenceFailed"), { tone: "error" }); }
				if (this.getSelectedEntry()?.recordId === entry.recordId && toggle.ownerDocument.activeElement === toggle.ownerDocument.body) {
					this.detailEl.querySelector(".recto-hub-note-toggle")?.focus();
				}
			}, "recto-hub-paper-note-menu");
			try {
				const result = await this.readPaperNoteOutlinePreview(entry);
				picker.update("outline", { disabled: !result.content, description: result.description });
			} catch { picker.update("outline", { disabled: true, description: __recto_ui_i18n.rectoUiText("hub.paperNote.readFailed") }); }
		}

		closeReadMenu(focus = false) {
			if (this.readMenuCleanup) this.readMenuCleanup(focus);
		}

		// One selection-only menu for reading and note style; execution stays on the primary button.
		openActionMenu(toggle, label, choices, onSelect, extraClass = "") {
			this.closeFlagMenu(); this.closeReadMenu();
			const doc = toggle.ownerDocument, anchor = toggle.parentElement;
			const host = doc.body.createDiv({ cls: "recto-ui recto-hub-action-menu-host" });
			const menu = host.createDiv({ cls: `recto-hub-read-menu ${extraClass}`.trim(), attr: { role: "menu", "aria-label": label } });
			const entries = new Map();
			const position = () => __recto_hub_model.positionHubActionMenu(menu, anchor);
			for (const choice of choices) {
				const item = menu.createEl("button", { cls: choice.selected ? "is-selected" : "",
					attr: { role: "menuitemradio", "aria-checked": String(!!choice.selected), tabindex: "-1" } });
				__recto_ui_brand.setChromeIcon(item.createSpan({ cls: "rc-icon" }), choice.icon);
				const copy = item.createSpan({ cls: "recto-hub-menu-copy" });
				copy.createSpan({ text: choice.label });
				const mark = item.createSpan({ cls: "rc-icon recto-hub-read-check" });
				if (choice.selected) __recto_ui_brand.setChromeIcon(mark, "check");
				item.disabled = !!choice.disabled; item.setAttribute("aria-disabled", String(item.disabled));
				item.title = item.disabled ? choice.description || "" : "";
				entries.set(choice.id, { item });
				item.addEventListener("click", event => {
					event.stopPropagation();
					if (item.disabled) return;
					this.closeReadMenu();
					void onSelect(choice.id);
				});
			}
			toggle.setAttribute("aria-expanded", "true");
			const outside = event => { if (!host.contains(event.target) && !toggle.contains(event.target)) this.closeReadMenu(); };
			const scroll = event => { if (!host.contains(event.target)) this.closeReadMenu(); };
			doc.addEventListener("pointerdown", outside, true); doc.addEventListener("focusin", outside);
			doc.addEventListener("scroll", scroll, true);
			this.readMenuCleanup = focus => {
				doc.removeEventListener("pointerdown", outside, true); doc.removeEventListener("focusin", outside);
				doc.removeEventListener("scroll", scroll, true); host.remove();
				toggle.setAttribute("aria-expanded", "false"); this.readMenuCleanup = null;
				if (focus && toggle.isConnected) toggle.focus();
			};
			menu.addEventListener("keydown", event => {
				event.stopPropagation();
				if (event.key === "Escape") { event.preventDefault(); this.closeReadMenu(true); return; }
				if (event.key === "Tab") { this.closeReadMenu(true); return; }
				if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
				event.preventDefault();
				const items = Array.from(menu.querySelectorAll("button:not(:disabled)"));
				const index = items.indexOf(doc.activeElement);
				items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
			});
			position();
			(menu.querySelector('button[aria-checked="true"]:not(:disabled)') || menu.querySelector("button:not(:disabled)"))?.focus();
			return {
				update: (id, result) => {
					if (!menu.isConnected) return;
					const entry = entries.get(id); if (!entry) return;
					entry.item.disabled = !!result.disabled; entry.item.setAttribute("aria-disabled", String(entry.item.disabled));
					entry.item.title = entry.item.disabled ? result.description || "" : ""; position();
				},
			};
		}

		openReadMenu(entry, state, actions, split, toggle) {
			this.openActionMenu(toggle, __recto_ui_i18n.rectoUiText("hub.chooseReadAction"), __recto_ui_brand.HUB_READ_ACTIONS.map(action => ({
				id: action, icon: __recto_ui_brand.HUB_READ_ICONS[action], label: __recto_ui_i18n.rectoUiText(`hub.readChoice.${action}`),
				selected: action === state.primary, disabled: !state.available.includes(action),
			})), action => {
				this.plugin.settings.hubReadAction = action;
				this.renderOpenActions(entry, actions);
				actions.querySelector(".recto-hub-read-toggle").focus();
				void this.plugin.save().catch(() => __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.readPreferenceFailed"), { tone: "error" }));
			});
		}

		// T83-O：单篇的删除排在图标行最右，与阅读动作隔开语义——它是危险动作，
		// 颜色只在 hover 时转 danger，静默时不抢眼（recto-ui 基调：色彩只表语义）。
		// 多选面板不用这个图标，它在那儿有一整行（见 renderBatchDetail）。
		renderDeleteIcon(icons) {
			const remove = icons.createEl("button", { cls: "recto-hub-detail-danger" });
			__recto_ui_brand.setChromeIcon(remove.createSpan({ cls: "rc-icon" }), "trash-2");
			remove.dataset.hubProcess = "delete";
			remove.disabled = !!this.processActionRunning;
			const title = __recto_ui_i18n.rectoUiText("hub.deletePaper");
			remove.setAttribute("title", title);
			remove.setAttribute("aria-label", title);
		}

		// T130：引用信息缺字段才出现这一行，可补时给「从 Crossref 补全」（本地与 Zotero 论文都可，不写回 Zotero）。
		renderCitationCheckRow(kv, entry) {
			const check = this.plugin.getHubCitationCheck ? this.plugin.getHubCitationCheck(entry) : null;
			if (!check || !check.missing.length) return;
			const fields = this.describeCitationFields(check.missing);
			kv.createSpan({ cls: "recto-hub-detail-key", text: __recto_ui_i18n.rectoUiText("hub.citeCheck") });
			const cell = kv.createSpan();
			cell.appendText(__recto_ui_i18n.rectoUiText("hub.citeCheck.missing", { fields }));
			if (!check.canFill) return;
			const filling = !!this.citationFilling?.has(entry.recordId);
			const action = cell.createSpan({ cls: "recto-hub-detail-more", text: __recto_ui_i18n.rectoUiText(filling ? "hub.citeCheck.filling" : "hub.citeCheck.fill") });
			if (filling) return;
			action.dataset.hubCiteFill = entry.recordId;
			action.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.citeCheck.fillHint"));
		}

		describeCitationFields(keys) {
			return keys.map(key => __recto_ui_i18n.rectoUiText(`hub.citeField.${key}`)).join(/^zh/i.test(__recto_ui_i18n.activeRectoUiLocale) ? "、" : ", ");
		}

		// 单篇（详情栏）与批量（右键）共用：查询中详情栏显示「正在查询…」，结束后单篇按结果提示、批量给一条汇总。
		async fillCitationMetadata(recordIds) {
			const filling = this.citationFilling ||= new Set();
			for (const id of recordIds) filling.add(id);
			this.renderDetail();
			if (recordIds.length > 1) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.citeCheck.batchStart", { count: recordIds.length }), { tone: "neutral", brief: true });
			try {
				const results = await this.plugin.fillPaperCitationMetadata(recordIds);
				if (recordIds.length === 1 && results.length === 1) {
					const result = results[0];
					const fields = this.describeCitationFields(result.missing || []);
					if (result.status === "filled") __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.citeCheck.filled"), { tone: "success" });
					else if (result.status === "partial") __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.citeCheck.partial", { fields }), { tone: "success" });
					else if (result.status === "nothing") __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.citeCheck.nothing", { fields }), { tone: "neutral" });
					else __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(result.status === "network" ? "hub.citeCheck.network" : "hub.citeCheck.notFound"), { tone: "attention" });
					return;
				}
				const counts = {};
				for (const result of results) counts[result.status] = (counts[result.status] || 0) + 1;
				const summary = ["filled", "partial", "nothing", "not_found", "network"].filter(status => counts[status])
					.map(status => __recto_ui_i18n.rectoUiText(`hub.citeCheck.batch.${status}`, { count: counts[status] }))
					.join(/^zh/i.test(__recto_ui_i18n.activeRectoUiLocale) ? "，" : ", ");
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.citeCheck.batchDone", { summary }), { tone: counts.filled || counts.partial ? "success" : "attention" });
			} catch {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.citeCheck.failed"), { tone: "error" });
			} finally {
				for (const id of recordIds) filling.delete(id);
				this.renderDetail();
			}
		}

		// 作者按人数收起：长作者表在 300px 栏里能铺十几行，后面的作者信息量很低。
		renderAuthorRow(kv, entry) {
			const authors = entry.authors || [];
			if (!authors.length) return;
			const lines = __recto_hub_progress.describeHubAuthorLines(authors);
			// 展开时把上限放到人数本身，拿到的 shown 就是清洗后的完整列表——
			// 不能拿原始 authors 去拼，空串被过滤后下标会错位。
			const full = __recto_hub_progress.describeHubAuthorLines(authors, Math.max(1, authors.length));
			kv.createSpan({ cls: "recto-hub-detail-key", text: __recto_ui_i18n.rectoUiText("hub.authors") });
			const cell = kv.createSpan({ cls: "recto-hub-detail-authors" });
			cell.appendText((this.authorsExpanded ? full.shown : lines.shown).join("、"));
			if (!lines.hidden && !this.authorsExpanded) return;
			const toggle = cell.createSpan({
				cls: "recto-hub-detail-more",
				text: this.authorsExpanded ? __recto_ui_i18n.rectoUiText("hub.collapseAuthors") : __recto_ui_i18n.rectoUiText("hub.moreAuthors", { count: lines.hidden }),
			});
			toggle.dataset.hubAuthorsToggle = "1";
			toggle.setAttribute("title", this.authorsExpanded
				? __recto_ui_i18n.rectoUiText("hub.collapseAuthorsHint")
				: __recto_ui_i18n.rectoUiText("hub.expandAuthorsHint", { count: lines.total }));
		}

		// T105-R：摘要默认显示前三行，「展开 / 收起」与作者行同一种做法；三行放得下就不出现开关。
		renderAbstractRow(kv, abstract) {
			kv.createSpan({ cls: "recto-hub-detail-key", text: __recto_ui_i18n.rectoUiText("hub.abstract") });
			const cell = kv.createDiv({ cls: "recto-hub-detail-abstract" });
			cell.toggleClass("is-expanded", !!this.abstractExpanded);
			const text = cell.createDiv({ cls: "recto-hub-detail-abstract-text", text: abstract });
			const toggle = cell.createSpan({
				cls: "recto-hub-detail-more",
				text: __recto_ui_i18n.rectoUiText(this.abstractExpanded ? "hub.collapseAuthors" : "hub.expandAbstract"),
			});
			toggle.dataset.hubAbstractToggle = "1";
			if (this.abstractExpanded || typeof requestAnimationFrame !== "function") return;
			requestAnimationFrame(() => {
				if (text.scrollHeight <= text.clientHeight + 1) toggle.remove();
			});
		}

		// 转换/翻译按钮。单选和多选共用，篇数由传进来的 entries 决定。
		// T81-S：「翻译」只有一个按钮，由它自己判断走不走转换——未转换的先转换再译，
		// 已转换无译文的只译。用户不需要知道底下是一段还是两段。
		renderProcessActions(container, entries) {
			const summary = __recto_hub_progress.summarizeHubSelection(entries);
			const target = this.plugin.settings?.documentLanguages?.translationTarget?.id;
			const translatable = target ? entries.filter(entry => !entry.translations?.some(record => record.targetLanguage.id === target)).length : summary.unconverted + summary.convertedWithoutTranslation;
			// 「部分未翻译」不算进 translatable：目前没有仅补译缺失块的操作；
			// 无可执行动作时不画空按钮区，批量概况仍保留数量。
			if (!translatable && !summary.unconverted) return;
			const box = container.createDiv({ cls: "recto-hub-process" });
			if (summary.unconverted) {
				const convert = box.createEl("button", { cls: "mod-cta" });
				__recto_ui_brand.setChromeIcon(convert.createSpan({ cls: "rc-icon" }), "file-cog");
				convert.createSpan({
					text: summary.total > 1 ? __recto_ui_i18n.rectoUiText("hub.convertSelected", { count: summary.unconverted }) : __recto_ui_i18n.rectoUiText("hub.convertThis"),
				});
				convert.dataset.hubProcess = "convert";
				// T160：论文库导览最后一步「试试转换」的亮区。
				convert.dataset.rcTour = "convert";
				convert.disabled = !!this.processActionRunning;
				convert.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.convertHint"));
			}
			if (translatable) {
				const translate = box.createEl("button", { cls: summary.unconverted ? "" : "mod-cta" });
				__recto_ui_brand.setChromeIcon(translate.createSpan({ cls: "rc-icon" }), "languages");
				translate.createSpan({
					text: summary.total > 1 ? __recto_ui_i18n.rectoUiText("hub.translateSelected", { count: translatable }) : __recto_ui_i18n.rectoUiText("hub.translateThis"),
				});
				translate.dataset.hubProcess = "translate";
				translate.disabled = !!this.processActionRunning;
				translate.setAttribute("title", summary.unconverted && summary.convertedWithoutTranslation
					? __recto_ui_i18n.rectoUiText("hub.translateMixedHint")
					: __recto_ui_i18n.rectoUiText(summary.unconverted ? "hub.translateUnconvertedHint" : "hub.translateOnlyHint"));
			}
			// T83-N-R：后处理开关搬去了设置页「高级设置」。Hub 这里不再摆第二个入口——
			// 它当时是主题原生复选框，与设置页的拨杆不是同一套控件；档位改由上传确认弹窗如实告知。
		}

		renderBatchDetail() {
			const entries = this.getSelectedEntries();
			const summary = __recto_hub_progress.summarizeHubSelection(entries);
			const heading = this.detailEl.createEl("h3", { text: __recto_ui_i18n.rectoUiText("hub.selectedCount", { count: summary.total }) });
			// T83-O 撤掉「清除选择」按钮的理由是 Escape 已经能做同样的事（注释在下面），
			// 但界面上一个字都没说过这件事。只补这一句提示，不把按钮加回来。
			heading.createSpan({ cls: "recto-hub-batch-hint", text: __recto_ui_i18n.rectoUiText("hub.escapeHint") });
			this.detailEl.createDiv({
				cls: "recto-hub-detail-sub",
				text: __recto_ui_i18n.rectoUiText("hub.batchSummary", { unconverted: summary.unconverted, withoutTranslation: summary.convertedWithoutTranslation, translated: summary.translated, partial: summary.partialTranslation }),
			});
			this.renderProcessActions(this.detailEl, entries);
			// T83-O：这一行原来是「清除选择」——Escape 就能做同样的事，占着多选面板唯一的动作位没有价值。
			// 删除接手这个位置，也就不必在多选时另摆一个孤零零的图标按钮。
			const actions = this.detailEl.createDiv({ cls: "recto-hub-detail-actions" });
			const remove = actions.createEl("button", { cls: "recto-hub-detail-danger" });
			__recto_ui_brand.setChromeIcon(remove.createSpan({ cls: "rc-icon" }), "trash-2");
			remove.createSpan({ text: __recto_ui_i18n.rectoUiText("hub.deleteSelected", { count: summary.total }) });
			remove.dataset.hubProcess = "delete";
			remove.disabled = !!this.processActionRunning;
			remove.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.deleteSelectedHint"));
			const list = this.detailEl.createDiv({ cls: "recto-hub-batch-list" });
			for (const entry of entries.slice(0, 8)) {
				list.createDiv({ cls: "recto-hub-batch-row", text: __recto_hub_model.localizeHubTitle(entry.titleOriginal) });
			}
			if (entries.length > 8) {
				list.createDiv({ cls: "recto-hub-batch-more", text: __recto_ui_i18n.rectoUiText("hub.morePapers", { count: entries.length - 8 }) });
			}
		}

		// 队列条：只显示「已提交但还没写回本地」这份持久化状态，一行，可点开明细。
		// 进度已经搬到状态栏，这里不再画进度轨道；正常情况下整条隐藏，用户根本看不见它。
		// 它存在的唯一理由：没登录或连不上后端时，转换结果卡在后端、那篇论文也不能重转，
		// 这是唯一能让用户看见此事的地方；而后端结果只保留 24 小时，过期即删且额度不退。
		renderQueue() {
			if (!this.queueEl) return;
			if (this.plugin.ensureTaskFeedback?.()) {
				this.queueEl.toggleClass("is-hidden", true);
				this.plugin.taskFeedback.render();
				return;
			}
			this.queueEl.empty();
			const view = this.plugin.getHubQueueView();
			this.queueEl.toggleClass("is-hidden", view.empty);
			// 只按「原因」报警，不按时长：写回反复失败才是真出事了。
			this.queueEl.toggleClass("is-stale", !!(view.counts.blocked || view.counts.localBlocked));
			if (view.empty) return;
			// blocked 的条目默认展开——自动重试已经停了，用户必须看见并处置它。
			if (view.counts.blocked || view.counts.localBlocked) this.queueExpanded = true;
			const head = this.queueEl.createDiv({ cls: "recto-hub-queue-head" });
			const caret = head.createSpan({ cls: "recto-hub-queue-caret", text: this.queueExpanded ? "▾" : "▸" });
			caret.dataset.hubQueue = "toggle";
			// 同一行的「再试一次 / 立即恢复」本来就是真 <button>，只有这个折叠三角键盘够不到。
			// 旁边那段摘要文字也挂着同一个 toggle，但它只是鼠标的大命中区，不再占一个 Tab 位。
			this.markAsButton(caret, __recto_ui_i18n.rectoUiText(this.queueExpanded ? "hub.collapseQueue" : "hub.expandQueue"));
			const cloudQueued = view.rows.filter(row => !row.local && !row.blocked && row.processingStage === "queued").length;
			const cloudProcessing = view.rows.filter(row => !row.local && !row.blocked && row.kind === "pending" && row.processingStage !== "queued").length;
			const cloudReady = view.rows.filter(row => !row.local && !row.blocked && row.kind === "ready").length;
			const summary = [
				view.counts.local ? __recto_ui_i18n.rectoUiText("queue.count", { count: view.counts.local }) : "",
				view.counts.blocked ? __recto_ui_i18n.rectoUiText("hub.writebackFailedCount", { count: view.counts.blocked }) : "",
				cloudQueued ? __recto_ui_i18n.rectoUiText("hub.cloudWaitingCount", { count: cloudQueued }) : "",
				cloudProcessing ? __recto_ui_i18n.rectoUiText("hub.cloudProcessingCount", { count: cloudProcessing }) : "",
				cloudReady ? __recto_ui_i18n.rectoUiText("hub.resultReadyCount", { count: cloudReady }) : "",
				view.oldestAgeText ? __recto_ui_i18n.rectoUiText("hub.oldest", { age: view.oldestAgeText }) : "",
			].filter(Boolean).join(" · ");
			const label = head.createSpan({ cls: "recto-hub-queue-label", text: summary });
			label.dataset.hubQueue = "toggle";
			const recover = head.createEl("button", { text: __recto_ui_i18n.rectoUiText(view.counts.blocked ? "hub.tryAgain" : "hub.recoverNow") });
			recover.dataset.hubQueue = view.counts.blocked ? "retry-blocked" : "recover";
			recover.disabled = !!this.queueActionRunning;
			recover.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.recoverHint"));
			if (!this.queueExpanded) return;
			for (const row of view.rows) {
				const el = this.queueEl.createDiv({ cls: `recto-hub-queue-row is-${row.kind}` });
				if (row.blocked) el.addClass("is-stale");
				el.createSpan({ cls: "recto-hub-queue-name", text: row.name });
				el.createSpan({
					cls: "recto-hub-queue-status",
					text: [row.local ? __recto_ui_i18n.rectoUiText(`queue.${row.status}`) : row.blocked ? __recto_ui_i18n.rectoUiText("hub.writebackFailed") : __recto_ui_i18n.rectoUiText(`hub.queueStatus.${row.processingStage || row.kind}`), row.ageText].filter(Boolean).join(" · "),
				});
				if (row.local && row.status !== "executing") {
					const cancel = el.createEl("button", { text: __recto_ui_i18n.rectoUiText("dialog.cancel") });
					cancel.dataset.hubQueue = "cancel-local";
					cancel.dataset.hubQueueTask = row.taskId;
					cancel.disabled = this.isQueueActionBusy("cancel-local", row.taskId);
				} else if (row.blocked && !row.local) {
					// 唯一的人工出路：放弃这条登记，让这篇论文重新可转换。
					const abandon = el.createEl("button", { text: __recto_ui_i18n.rectoUiText("hub.abandon") });
					abandon.dataset.hubQueue = "abandon";
					abandon.disabled = this.isQueueActionBusy("abandon", row.taskId);
					abandon.dataset.hubQueueTask = row.taskId;
					abandon.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.abandonHint"));
				}
			}
			const blockedFailure = (view.rows.find(row => row.blocked && row.failure) || {}).failure;
			const message = blockedFailure || __recto_diagnostics.localizeStoredUiError(this.plugin.pendingBackendLastRecoveryError, __recto_ui_i18n.rectoUiText("error.writeback"));
			if (message) {
				this.queueEl.createDiv({
					cls: "recto-hub-queue-error",
					text: view.counts.blocked
						? __recto_ui_i18n.rectoUiText("hub.writebackFailureDetail", { error: message, hours: __recto_hub_progress.HUB_QUEUE_RESULT_TTL_HOURS })
						: __recto_ui_i18n.rectoUiText("hub.recoveryFailure", { error: message }),
				});
			}
		}

		handleQueueClick(event) {
			const button = event.target && event.target.closest ? event.target.closest("[data-hub-queue]") : null;
			if (!button) return;
			const action = button.dataset.hubQueue;
			if (action === "toggle") {
				this.queueExpanded = !this.queueExpanded;
				this.renderQueue();
				return;
			}
			const taskId = button.dataset.hubQueueTask;
			if (action === "cancel-local") {
				if (this.isQueueActionBusy(action, taskId)) return;
				const pending = this.plugin.localQueueCancelIds ||= new Set();
				pending.add(taskId); button.disabled = true;
				return this.plugin.cancelLocalTaskIntent(taskId).catch(() => { __recto_ui_i18n.setRectoInlineFeedback(this, "queue", __recto_ui_i18n.rectoUiText("queue.saveFailed")); })
					.finally(() => { pending.delete(taskId); this.renderQueue(); });
			}
			if (!["retry-blocked", "abandon", "recover"].includes(action) || this.isQueueActionBusy(action, taskId)) return;
			const abandoning = action === "abandon";
			if (abandoning) (this.plugin.hubQueueAbandonIds ||= new Set()).add(taskId);
			else this.queueActionRunning = true;
			const sync = () => {
				for (const item of this.queueEl.querySelectorAll("button[data-hub-queue]")) item.disabled = this.isQueueActionBusy(item.dataset.hubQueue, item.dataset.hubQueueTask);
			};
			sync();
			return this.yieldForActionFeedback().then(() => {
				this.plugin.scheduleLocalTaskQueue?.();
				if (action === "retry-blocked") return this.plugin.retryBlockedPendingBackendTasks(taskId);
				if (action === "abandon") return this.plugin.abandonPendingBackendTask(taskId);
				return this.plugin.recoverPendingBackendTasksFromCommand();
			}).catch(() => { __recto_ui_i18n.setRectoInlineFeedback(this, "queue", __recto_ui_i18n.rectoUiText("hub.context.failed")); })
				.finally(() => {
					if (abandoning) this.plugin.hubQueueAbandonIds.delete(taskId);
					else this.queueActionRunning = false;
					sync();
				});
		}

		isQueueActionBusy(action, taskId) {
			if (action === "cancel-local") return !!this.plugin.localQueueCancelIds?.has(taskId);
			if (action === "abandon") return !!(this.plugin.hubQueueAbandonIds?.has(taskId) || this.plugin.isPendingBackendTaskRecovering?.(taskId));
			return !!this.queueActionRunning;
		}

		handleListScroll() {
			if (this.renderedCount >= this.visible.length) return;
			const el = this.listEl;
			if (el.scrollTop + el.clientHeight < el.scrollHeight - 240) return;
			this.appendListChunk();
		}

		findRecordId(target) {
			const row = target && target.closest ? target.closest("[data-hub-record]") : null;
			return row ? row.dataset.hubRecord : "";
		}

		// 四种手势沿用资源管理器/Obsidian 惯例：单击选一条并设锚点，Shift 范围选，
		// Ctrl/Cmd 加减单条，Ctrl/Cmd+A 全选当前可见。用户不需要学新东西。
		handleListClick(event) {
			if (event.target && event.target.closest && event.target.closest("[data-hub-pending-row]")) {
				event.preventDefault();
				this.setPendingMode(true);
				return;
			}
			const clearFilters = event.target && event.target.closest
				? event.target.closest("[data-hub-clear-filters]")
				: null;
			if (clearFilters) {
				event.preventDefault();
				// 空态现在有两个按钮（保留搜索词 / 全清），按钮自己说清要清哪些，这里不再写死 "all"。
				this.clearHubFilter(clearFilters.dataset.hubClearFilters || "all");
				return;
			}
			const emptyImport = event.target && event.target.closest
				? event.target.closest("[data-hub-empty-import]")
				: null;
			if (emptyImport) {
				event.preventDefault();
				void this.plugin.importZoteroLibrary();
				return;
			}
			const emptyIntake = event.target && event.target.closest ? event.target.closest("[data-hub-empty-intake]") : null;
			if (emptyIntake) {
				event.preventDefault();
				event.stopPropagation();
				this.openQuickAdd();
				return;
			}
			const toggle = event.target && event.target.closest ? event.target.closest("[data-hub-status-toggle]") : null;
			if (toggle) {
				event.preventDefault();
				event.stopPropagation();
				void this.cycleStatus(toggle.dataset.hubStatusToggle);
				return;
			}
			const recordId = this.findRecordId(event.target);
			if (!recordId) return;
			if (event.shiftKey) {
				event.preventDefault();
				// Shift 点会顺手拖出文字选区，行上的 user-select:none 挡住大部分，这里再清一次残留。
				if (typeof window !== "undefined" && window.getSelection) {
					const selection = window.getSelection();
					if (selection && selection.removeAllRanges) selection.removeAllRanges();
				}
				const anchor = this.anchorRecordId || this.selectedRecordId || recordId;
				const range = __recto_hub_progress.resolveHubRangeSelection(this.visible, anchor, recordId);
				this.setSelection(range.length ? range : [recordId], recordId);
				return;
			}
			if (event.ctrlKey || event.metaKey) {
				event.preventDefault();
				const next = new Set(this.selectedIds);
				if (next.has(recordId)) next.delete(recordId);
				else next.add(recordId);
				this.setSelection(next, next.has(recordId) ? recordId : this.selectedRecordId, { anchor: recordId });
				return;
			}
			// 普通点击 = 选中 + 进详情。Ctrl/Shift 那两条分支已经在上面 return 了，多选不会被推走；
			// 键盘上下键走的是 setSelection，也不会——**推进是「点击意图」，不是选中状态的副作用**。
			// 已经选中的行再点一次同样要推进，所以这句排在下面那条早退之前。
			// 宽档下它只是把 activePane 写成 "detail"，没有对应 CSS 规则，看不出任何变化。
			this.setActivePane("detail");
			if (recordId === this.selectedRecordId && this.selectedIds.size <= 1) return;
			this.setSelection([recordId], recordId, { anchor: recordId });
		}

		refreshPaperFlags(recordIds) {
			if (recordIds.includes(this.flagMenuRecordId)) this.closeFlagMenu();
			for (const entry of this.entries) {
				if (!recordIds.includes(entry.recordId)) continue;
				entry.paperFlags = __recto_hub_model.normalizeHubPaperFlags(this.plugin.paperFlags?.[entry.recordId]);
				const visible = this.visible.find(item => item.recordId === entry.recordId);
				if (visible) visible.paperFlags = entry.paperFlags;
				const cell = this.findRowEl(entry.recordId)?.querySelector(".recto-hub-col-title");
				if (cell) this.syncRowPaperFlags(cell, entry);
			}
			// T155：左栏标记计数跟着变（某个标记第一次出现 / 全部摘掉时那一行要出现 / 消失）；
			// 正在按标记筛选时，摘掉标记的论文要离开列表，与按阅读状态筛选时改圆点同一规矩。
			this.renderNav();
			if (this.filters.flag) this.applyFilters({ preserveDetail: true, preserveScroll: true, quiet: true });
		}

		closeFlagMenu(focus = false) {
			if (this.flagMenuCleanup) this.flagMenuCleanup(focus);
		}

		async runInlinePaperFlagAction(recordId, flag, enabled, anchor) {
			const action = `flag:${enabled ? "add" : "remove"}:${flag}`;
			if (this.isContextActionBusy([recordId], action)) return;
			this.closeFlagMenu(true);
			const doc = anchor.ownerDocument, hadFocus = doc.activeElement === anchor;
			await this.runContextAction([recordId], action, { cachedEntries: true });
			if (hadFocus && this.rootEl?.isConnected && (doc.activeElement === anchor || doc.activeElement === doc.body)) this.findRowEl(recordId)?.querySelector(".recto-hub-flag-add")?.focus({ preventScroll: true });
		}

		openFlagMenu(recordId, anchor) {
			if (this.isContextActionBusy([recordId], "flag:clear")) return;
			if (this.flagMenuRecordId === recordId) { this.closeFlagMenu(true); return; }
			this.closeFlagMenu(); this.closeContextMenu(); this.closeReadMenu();
			const entry = this.entries.find(item => item.recordId === recordId);
			if (!entry) return;
			const flags = __recto_hub_model.normalizeHubPaperFlags(this.plugin.paperFlags?.[recordId]), doc = anchor.ownerDocument, win = doc.defaultView;
			const menu = doc.body.createDiv({ cls: "recto-ui recto-hub-flag-menu", attr: { role: "dialog", "aria-label": __recto_ui_i18n.rectoUiText("hub.flags.add"), tabindex: "-1" } });
			const enabled = [];
			for (const flag of __recto_hub_model.HUB_PAPER_FLAGS) {
				const present = flags.includes(flag.id), name = __recto_ui_i18n.rectoUiText(`hub.flag.${flag.id}`);
				const label = present ? __recto_ui_i18n.rectoUiText("hub.flags.present", { label: name }) : name;
				const button = menu.createEl("button", { cls: "recto-hub-paper-flag", attr: { type: "button", "aria-label": label, title: label, "data-paper-flag": flag.id } });
				button.disabled = present; __recto_ui_brand.setChromeIcon(button, flag.icon);
				button.addEventListener("click", event => { event.stopPropagation(); void this.runInlinePaperFlagAction(recordId, flag.id, true, anchor); });
				if (!present) enabled.push(button);
			}
			const keydown = event => {
				if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.closeFlagMenu(true); return; }
				if (!menu.contains(event.target)) return;
				event.stopPropagation();
				if (event.key === "Tab") { this.closeFlagMenu(true); return; }
				if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
				event.preventDefault();
				const index = enabled.indexOf(doc.activeElement);
				const next = event.key === "Home" ? 0 : event.key === "End" ? enabled.length - 1 : (index + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) + enabled.length) % enabled.length;
				enabled[next]?.focus();
			};
			const outside = event => { if (!menu.contains(event.target) && !anchor.contains(event.target)) this.closeFlagMenu(); };
			const dismiss = () => this.closeFlagMenu();
			doc.addEventListener("pointerdown", outside, true); doc.addEventListener("focusin", outside);
			doc.addEventListener("keydown", keydown, true); doc.addEventListener("scroll", dismiss, true);
			win.addEventListener("resize", dismiss); win.addEventListener("blur", dismiss);
			anchor.setAttribute("aria-expanded", "true"); this.flagMenuRecordId = recordId;
			this.flagMenuCleanup = focus => {
				doc.removeEventListener("pointerdown", outside, true); doc.removeEventListener("focusin", outside);
				doc.removeEventListener("keydown", keydown, true); doc.removeEventListener("scroll", dismiss, true);
				win.removeEventListener("resize", dismiss); win.removeEventListener("blur", dismiss);
				menu.remove(); anchor.setAttribute("aria-expanded", "false");
				this.flagMenuCleanup = null; this.flagMenuRecordId = null;
				if (focus && anchor.isConnected) anchor.focus({ preventScroll: true });
			};
			__recto_hub_model.positionHubFlagPopover(menu, anchor);
			(enabled[0] || menu).focus({ preventScroll: true });
		}

		appendCitationFormatItems(menu, add) {
			const current = __recto_library_citations.resolvePaperCitationStyle(this.plugin.settings?.citationStyle, __recto_ui_i18n.activeRectoUiLocale);
			for (const style of __recto_library_citations.PAPER_CITATION_STYLES) add(menu, __recto_ui_i18n.rectoUiText(`hub.cite.${style}`), "quote", `copy:bib:${style}`, false, style === current);
			menu.addSeparator();
			for (const format of __recto_library_citations.PAPER_CITATION_EXPORTS) add(menu, __recto_ui_i18n.rectoUiText(`hub.cite.${format}`), "braces", `copy:export:${format}`);
		}

		// T129：详情栏引用按钮的右键菜单——各种参考文献格式、正文引用与导出。
		handleDetailContextMenu(event) {
			const cite = event.target && event.target.closest ? event.target.closest("[data-hub-cite]") : null;
			if (!cite || typeof api.Menu !== "function") return;
			event.preventDefault();
			event.stopPropagation();
			this.closeContextMenu();
			const ids = [cite.dataset.hubCite];
			const menu = new api.Menu();
			const add = (parent, title, icon, action, disabled = false, checked = false) => parent.addItem(item => {
				item.setTitle(title).setIcon(icon).setDisabled(disabled || this.isContextActionBusy(ids, action)).onClick(() => this.runContextAction(ids, action));
				if (checked && typeof item.setChecked === "function") item.setChecked(true);
			});
			this.appendCitationFormatItems(menu, add);
			menu.addSeparator();
			add(menu, __recto_ui_i18n.rectoUiText("hub.context.copyCitation"), "quote", "copy:citation");
			this.contextMenu = menu;
			menu.onHide(() => { if (this.contextMenu === menu) this.contextMenu = null; });
			__recto_hub_model.showHubContextMenu(menu, event, cite);
		}

		closeContextMenu() {
			const menu = this.contextMenu;
			this.contextMenu = null;
			if (menu) menu.hide();
		}

		handleListContextMenu(event) {
			this.closeFlagMenu();
			const targetId = this.findRecordId(event.target) || (event.type === "keydown" ? this.selectedRecordId : "");
			const entries = __recto_hub_model.resolveHubContextSelection(this.visible, this.selectedIds, targetId);
			if (!entries.length) return;
			event.preventDefault();
			event.stopPropagation();
			this.closeReadMenu();
			this.closeContextMenu();
			if (!this.selectedIds.has(targetId)) this.setSelection([targetId], targetId, { anchor: targetId });
			if (typeof api.Menu !== "function") {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.context.unavailable"), { tone: "attention" });
				return;
			}
			const menu = new api.Menu();
			const ids = entries.map(entry => entry.recordId);
			const busy = action => this.isContextActionBusy(ids, action);
			const countLabel = (key, count = entries.length) => {
				const label = __recto_ui_i18n.rectoUiText(key);
				return entries.length > 1 ? __recto_ui_i18n.rectoUiText(count < entries.length ? "hub.context.available" : "hub.context.count", { label, count, total: entries.length }) : label;
			};
			const add = (parent, title, icon, action, disabled = false, checked = false) => parent.addItem(item => {
				item.setTitle(title).setIcon(icon).setDisabled(disabled || busy(action)).onClick(() => this.runContextAction(ids, action));
				if (checked && typeof item.setChecked === "function") item.setChecked(true);
				if (action === "delete" && typeof item.setWarning === "function") item.setWarning(true);
			});
			const submenu = (title, icon, build) => menu.addItem(item => {
				item.setTitle(title).setIcon(icon);
				if (typeof item.setSubmenu === "function") build(item.setSubmenu());
				else item.onClick(event => { // Older hosts: another native menu, no custom DOM menu.
					const child = new api.Menu(); build(child); this.contextMenu = child;
					child.onHide(() => { if (this.contextMenu === child) this.contextMenu = null; });
					__recto_hub_model.showHubContextMenu(child, event, this.findRowEl(targetId) || this.listEl);
				});
			});
			const folders = this.plugin.getHubContextFiles(entries, "folder");
			add(menu, countLabel("hub.context.copyPaths", entries.length - folders.missing), "clipboard", "copy:folder", !folders.paths.length);
			submenu(countLabel("hub.context.copyFiles"), "copy", child => {
				for (const role of ["pdf", "source", "translation", "summary"]) {
					const files = this.plugin.getHubContextFiles(entries, role);
					const key = role === "pdf" ? "hub.readChoice.pdf" : `hub.context.${role}`;
					add(child, countLabel(key, entries.length - files.missing), "file-text", `copy:${role}`,
						!files.paths.length || !["win32", "darwin"].includes(process.platform));
				}
			});
			// T124：链接与引用用论文的称呼（Harvard 作者 年份），给 Canvas / 正文直接粘贴。
			add(menu, countLabel("hub.context.copyLink"), "link", "copy:link", !entries.some(entry => entry.sourcePath || entry.pdfPath));
			add(menu, countLabel("hub.context.copyCitation"), "quote", "copy:citation");
			// T129：参考文献（GB/T 7714 / APA / IEEE / MLA，默认格式打勾）与 BibTeX / RIS / CSL-JSON。
			submenu(countLabel("hub.context.copyBibliography"), "book-open-text", child => this.appendCitationFormatItems(child, add));
			// T130：只有选中论文里真有可补的缺字段才出现，不占菜单。
			const fillable = this.plugin.getHubCitationCheck ? ids.filter(id => {
				const check = this.plugin.getHubCitationCheck({ recordId: id });
				return check.canFill && check.missing.length;
			}) : [];
			if (fillable.length) menu.addItem(item => item.setTitle(countLabel("hub.context.fillCitation", fillable.length)).setIcon("search-check")
				.setDisabled(this.isContextActionBusy(fillable, "cite:fill")).onClick(() => this.runContextAction(fillable, "cite:fill")));
			menu.addSeparator();
			add(menu, __recto_ui_i18n.rectoUiText("hub.context.revealVault"), "folder-tree", "reveal:vault", entries.length !== 1 || !folders.paths.length);
			add(menu, __recto_ui_i18n.rectoUiText(process.platform === "darwin" ? "hub.context.revealFinder" : "hub.context.revealSystem"), "folder-open", "reveal:system", entries.length !== 1 || !folders.paths.length);
			menu.addSeparator();
			submenu(__recto_ui_i18n.rectoUiText("hub.context.mark"), "circle-check", child => {
				for (const flag of __recto_hub_model.HUB_PAPER_FLAGS) {
					const count = entries.filter(entry => __recto_hub_model.normalizeHubPaperFlags(entry.paperFlags).includes(flag.id)).length;
					const checked = count === entries.length;
					const label = __recto_ui_i18n.rectoUiText(`hub.flag.${flag.id}`);
					child.addItem(item => item.setTitle(count && !checked ? __recto_ui_i18n.rectoUiText("hub.context.available", { label, count, total: entries.length }) : label)
						.setIcon(flag.icon).setChecked(checked).setDisabled(busy(`flag:add:${flag.id}`))
						.onClick(() => this.runContextAction(ids, `flag:${checked ? "remove" : "add"}:${flag.id}`)));
				}
				child.addSeparator();
				for (const status of ["unread", "reading", "read"]) {
					child.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText(`hub.${status}`))
						.setChecked(entries.every(entry => entry.readingStatus === status))
						.setDisabled(busy(`status:${status}`) || !entries.some(entry => entry.readingKey))
						.onClick(() => this.runContextAction(ids, `status:${status}`)));
				}
				child.addSeparator();
				add(child, __recto_ui_i18n.rectoUiText("hub.flags.clear"), "", "flag:clear", !entries.some(entry => __recto_hub_model.normalizeHubPaperFlags(entry.paperFlags).length));
			});
			menu.addSeparator();
			this.addCollectionMenuItems(menu, entries);
			menu.addSeparator();
			const summary = __recto_hub_progress.summarizeHubSelection(entries);
			const target = this.plugin.settings?.documentLanguages?.translationTarget?.id;
			const translatable = target ? entries.filter(entry => !entry.translations?.some(record => record.targetLanguage.id === target)).length : summary.unconverted + summary.convertedWithoutTranslation;
			add(menu, countLabel("hub.context.convert", summary.unconverted), "file-cog", "convert", !summary.unconverted);
			add(menu, countLabel("hub.context.translate", translatable), "languages", "translate", !translatable);
			menu.addSeparator();
			this.appendExtensionMenuItems(menu, ids);
			add(menu, countLabel("hub.context.rename"), "pencil", "rename");
			add(menu, countLabel("hub.context.delete"), "trash-2", "delete");
			this.contextMenu = menu;
			menu.onHide(() => { if (this.contextMenu === menu) this.contextMenu = null; });
			__recto_hub_model.showHubContextMenu(menu, event, this.findRowEl(targetId) || this.listEl);
		}

		// ── T106 分类管理 ─────────────────────────────────────────────
		// 当前所在的具体分类（「全部」「未分类」与待补视图里没有来源分类，移动等同添加）。
		getCollectionSource() {
			if (this.pendingMode) return null;
			const parts = __recto_zotero_metadata.hubCollectionPathToParts(this.filters?.collectionPath);
			return parts.length ? parts : null;
		}

		addCollectionMenuItems(menu, entries) {
			const ids = entries.map(entry => entry.recordId);
			const source = this.getCollectionSource();
			const label = key => __recto_ui_i18n.rectoUiText(key);
			if (source) {
				menu.addItem(item => item.setTitle(label("hub.context.moveTo")).setIcon("folder-input")
					.onClick(() => this.pickCollectionFor(ids, "move")));
			}
			menu.addItem(item => item.setTitle(label("hub.context.addTo")).setIcon("folder-plus")
				.onClick(() => this.pickCollectionFor(ids, "add")));
			if (source) {
				menu.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText("hub.context.removeFrom", { name: source[source.length - 1] })).setIcon("folder-minus")
					.onClick(() => void this.runCollectionChange(ids, { mode: "remove", source, includeSubcollections: this.filters.includeSubcollections !== false },
						count => __recto_ui_i18n.rectoUiText("collections.removed", { count, name: source[source.length - 1] }))));
			}
			const overridden = entries.filter(entry => entry.collectionOverride).map(entry => entry.recordId);
			if (overridden.length) {
				menu.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText("hub.context.resetCollections")).setIcon("rotate-ccw")
					.onClick(() => void this.resetCollections(overridden)));
			}
		}

		pickCollectionFor(ids, mode) {
			const source = this.getCollectionSource();
			const paths = this.plugin.listRectoCollectionPaths().filter(parts => !(mode === "move" && source && __recto_zotero_metadata.sameRectoCollectionParts([parts], [source])));
			openRectoCollectionPicker(this.app, {
				paths, allowCreate: true,
				placeholder: __recto_ui_i18n.rectoUiText(mode === "move" ? "collections.pickerMove" : "collections.pickerAdd"),
				actionLabel: __recto_ui_i18n.rectoUiText(mode === "move" ? "collections.actionMove" : "collections.actionAdd"),
				onChoose: (target) => void this.runCollectionChange(ids, {
					mode: mode === "move" && source ? "move" : "add", target, source,
					includeSubcollections: this.filters.includeSubcollections !== false,
				}, count => __recto_ui_i18n.rectoUiText(mode === "move" && source ? "collections.moved" : "collections.added", { count, name: target[target.length - 1] })),
			});
		}

		async runCollectionChange(ids, change, describe) {
			try {
				const result = await this.plugin.changePaperCollections(ids, change);
				if (!result.changed) {
					__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("collections.unchanged"), { brief: true });
					return;
				}
				this.showCollectionUndo(describe(result.changed), () => this.plugin.restorePaperCollections(result.undo));
			} catch (error) {
				__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("collections.failed")), { tone: "error" });
			}
		}

		async resetCollections(ids) {
			try {
				const result = await this.plugin.resetPaperCollectionsToZotero(ids);
				if (result.changed) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("collections.reset", { count: result.changed }), { tone: "success", brief: true });
			} catch (error) {
				__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("collections.failed")), { tone: "error" });
			}
		}

		showCollectionUndo(text, undo) {
			this.showHubBar(text, { undo });
		}

		// 列表底部的提示条：分类改动带「撤销」；拖入 PDF 的进度（timeout 为 0 时常驻）与结果不带按钮。
		showHubBar(text, options = {}) {
			this.collectionUndo = options.undo || null;
			window.clearTimeout(this.collectionUndoTimer);
			this.undoTextEl.setText(text);
			const button = this.undoEl.querySelector(".recto-hub-undo-button");
			if (button) button.toggleClass("is-hidden", !this.collectionUndo);
			this.undoEl.toggleClass("is-hidden", false);
			const timeout = options.timeout === undefined ? 10000 : options.timeout;
			if (timeout) this.collectionUndoTimer = window.setTimeout(() => this.hideCollectionUndo(), timeout);
		}

		hideCollectionUndo() {
			window.clearTimeout(this.collectionUndoTimer);
			this.collectionUndo = null;
			if (this.undoEl) this.undoEl.toggleClass("is-hidden", true);
		}

		async undoCollectionChange() {
			const undo = this.collectionUndo;
			this.hideCollectionUndo();
			if (!undo) return;
			try {
				await undo();
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("collections.undone"), { brief: true });
			} catch (error) {
				__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("collections.failed")), { tone: "error" });
			}
		}

		// 拖动：拖的是已选中的行就带上整组，否则只带这一行。拖到左栏分类认 this.dragIds；
		// T126 起同时把论文文件交给 Obsidian（类型跟「阅读 ▾」偏好），拖进 Canvas 是文件卡、拖进笔记是链接。
		// 宿主缺 dragManager 或这几篇都没有文件时退回 `[[…|称呼]]` 文本，不再露出 recordId。
		handlePaperDragStart(event) {
			const id = this.findRecordId(event.target);
			if (!id || !event.dataTransfer) return;
			const ids = this.selectedIds.has(id) ? [...this.selectedIds] : [id];
			this.dragIds = ids;
			const entries = ids.map(recordId => this.entries.find(entry => entry.recordId === recordId)).filter(Boolean);
			if (this.plugin.startHubFileDrag(event, __recto_ui_brand.resolveHubDragPaths(entries, this.plugin.settings.hubReadAction).paths)) return;
			event.dataTransfer.effectAllowed = "copyMove";
			event.dataTransfer.setData("text/plain", this.plugin.getHubPaperDragText(entries) || __recto_ui_i18n.rectoUiText("collections.dragCount", { count: ids.length }));
			const ghost = document.body.createDiv({ cls: "recto-ui recto-hub-drag-ghost", text: __recto_ui_i18n.rectoUiText("collections.dragCount", { count: ids.length }) });
			if (typeof event.dataTransfer.setDragImage === "function") event.dataTransfer.setDragImage(ghost, -12, -8);
			window.setTimeout(() => ghost.remove(), 0);
		}

		// T126：详情栏的阅读/摘要/笔记按钮可以直接拖出对应文件，偶尔想拖别的类型时不用改偏好。
		handleDetailDragStart(event) {
			const button = event.target && event.target.closest ? event.target.closest("[data-hub-drag-path]") : null;
			if (!button || !event.dataTransfer) return;
			if (!this.plugin.startHubFileDrag(event, [button.dataset.hubDragPath])) event.preventDefault();
		}

		endPaperDrag() {
			this.dragIds = null;
			for (const row of this.navEl.querySelectorAll(".is-drop-target")) row.removeClass("is-drop-target");
		}

		getDropRow(event) {
			if (!this.dragIds && !__recto_library_intake.isRectoFileDrag(event)) return null;
			const row = event.target && event.target.closest ? event.target.closest("[data-hub-collection]") : null;
			if (!row) return null;
			return row;
		}

		dropMode(event, targetPath) {
			if (targetPath === __recto_settings_defaults.UNFILED_COLLECTION) return "set";
			return this.getCollectionSource() && !(event.ctrlKey || event.altKey || event.metaKey) ? "move" : "add";
		}

		handleNavDragOver(event) {
			const row = this.getDropRow(event);
			if (!row) return;
			event.preventDefault();
			if (!this.dragIds) {
				// T107：从系统拖进来的 PDF 放到某个分类上（未分类条目＝不放进任何分类）。
				event.stopPropagation();
				if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
				for (const other of this.navEl.querySelectorAll(".is-drop-target")) if (other !== row) other.removeClass("is-drop-target");
				row.addClass("is-drop-target");
				return;
			}
			const mode = this.dropMode(event, row.dataset.hubCollection);
			if (event.dataTransfer) event.dataTransfer.dropEffect = mode === "add" ? "copy" : "move";
			for (const other of this.navEl.querySelectorAll(".is-drop-target")) if (other !== row) other.removeClass("is-drop-target");
			row.addClass("is-drop-target");
		}

		handleNavDragLeave(event) {
			const row = this.getDropRow(event);
			if (row && !(event.relatedTarget && row.contains(event.relatedTarget))) row.removeClass("is-drop-target");
		}

		handleNavDrop(event) {
			const row = this.getDropRow(event);
			const ids = this.dragIds;
			this.endPaperDrag();
			if (row && !ids && __recto_library_intake.isRectoFileDrag(event)) {
				event.preventDefault();
				event.stopPropagation();
				void this.addDroppedFiles(event.dataTransfer.files, __recto_zotero_metadata.hubCollectionPathToParts(row.dataset.hubCollection));
				return;
			}
			if (!row || !ids) return;
			event.preventDefault();
			const path = row.dataset.hubCollection;
			const mode = this.dropMode(event, path);
			const target = mode === "set" ? null : __recto_zotero_metadata.hubCollectionPathToParts(path);
			const source = this.getCollectionSource();
			if (target && source && __recto_zotero_metadata.sameRectoCollectionParts([target], [source])) return;
			void this.runCollectionChange(ids, { mode, target, source, includeSubcollections: this.filters.includeSubcollections !== false },
				count => mode === "set" ? __recto_ui_i18n.rectoUiText("collections.unfiledDone", { count })
					: __recto_ui_i18n.rectoUiText(mode === "move" ? "collections.moved" : "collections.added", { count, name: target[target.length - 1] }));
		}

		// 左栏右键：分类行给新建子分类 / 重命名 / 移动到 / 删除；标题行与空白处给新建分类。
		handleNavContextMenu(event) {
			if (event.target && event.target.closest && event.target.closest("input")) return;
			const row = event.target && event.target.closest ? event.target.closest("[data-hub-collection]") : null;
			const path = row ? row.dataset.hubCollection : "";
			if (row && path === __recto_settings_defaults.UNFILED_COLLECTION) return;
			if (!row && event.target.closest && event.target.closest("[data-hub-status], [data-hub-flag]")) return;
			if (typeof api.Menu !== "function") return;
			event.preventDefault();
			event.stopPropagation();
			const menu = new api.Menu();
			if (!row) {
				menu.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText("collections.newRoot")).setIcon("folder-plus").onClick(() => this.beginCollectionCreate([])));
				// T120：原挂在「分类」标题上的范围开关；空白处与「我的文库」右键都能找到。
				menu.addSeparator();
				menu.addItem(item => {
					item.setTitle(__recto_ui_i18n.rectoUiText("hub.includeSubcollections")).setIcon("folder-tree")
						.onClick(() => this.toggleIncludeSubcollections());
					if (typeof item.setChecked === "function") item.setChecked(this.filters.includeSubcollections !== false);
				});
			} else {
				const parts = __recto_zotero_metadata.hubCollectionPathToParts(path);
				const node = __recto_zotero_metadata.findZoteroCollectionTreeNode(this.tree, path);
				menu.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText("collections.newChild")).setIcon("folder-plus").onClick(() => this.beginCollectionCreate(parts)));
				menu.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText("collections.rename")).setIcon("pencil").onClick(() => this.beginCollectionRename(row, parts)));
				menu.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText("collections.moveTo")).setIcon("folder-input").onClick(() => this.pickCollectionParent(parts)));
				menu.addSeparator();
				menu.addItem(item => {
					item.setTitle(__recto_ui_i18n.rectoUiText("collections.delete")).setIcon("trash-2").setDisabled(!!node && node.count > 0)
						.onClick(() => void this.deleteCollection(parts));
					if (typeof item.setWarning === "function") item.setWarning(true);
				});
			}
			this.holdNavOpen();
			// 菜单项回调与收起在同一次点击里跑完；推到下一轮再看，输入框若已出现就由它收尾时放开。
			if (typeof menu.onHide === "function") menu.onHide(() => setTimeout(() => {
				if (!this.navEl.querySelector(".recto-hub-nav-input")) this.releaseNavHold();
			}, 0));
			menu.showAtMouseEvent(event);
		}

		// 在左栏原处放一个输入框：回车确认，Esc 取消，失焦时有内容就确认。
		editNavName(host, initial, commit) {
			const input = host.createEl("input", { cls: "recto-hub-nav-input", attr: { type: "text", value: initial, placeholder: __recto_ui_i18n.rectoUiText("collections.namePlaceholder"), spellcheck: "false" } });
			input.value = initial;
			let done = false;
			const finish = async (accept) => {
				if (done) return;
				done = true;
				const value = input.value.trim();
				if (accept && value && value !== initial) {
					try { await commit(value); } catch (error) {
						__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("collections.failed")), { tone: "error" });
					}
				}
				this.renderNav();
				this.releaseNavHold();
			};
			input.addEventListener("keydown", (event) => {
				event.stopPropagation();
				if (event.key === "Enter") { event.preventDefault(); void finish(true); }
				else if (event.key === "Escape") { event.preventDefault(); void finish(false); }
			});
			input.addEventListener("blur", () => void finish(true));
			input.focus();
			input.select();
			return input;
		}

		beginCollectionCreate(parentParts) {
			if (parentParts.length) {
				for (let depth = 1; depth <= parentParts.length; depth++) this.collapsedPaths.delete(__recto_zotero_metadata.getZoteroCollectionPathKey(parentParts.slice(0, depth)));
				this.renderNav();
			}
			const parentRow = parentParts.length ? this.navEl.querySelector(`[data-hub-collection="${CSS.escape(__recto_zotero_metadata.getZoteroCollectionPathKey(parentParts))}"]`) : null;
			const depth = parentParts.length;
			let container = this.navEl;
			let before = null;
			if (parentRow) {
				const branch = parentRow.closest(".recto-hub-nav-branch");
				const inner = branch && branch.querySelector(":scope > .recto-hub-nav-children > .recto-hub-nav-children-inner");
				if (inner) container = inner; else { container = branch; }
			} else {
				before = this.navEl.querySelector("[data-hub-collection=\"" + __recto_settings_defaults.UNFILED_COLLECTION + "\"]");
				before = before ? before.closest(".recto-hub-nav-branch") : null;
			}
			const row = container.createDiv({ cls: `recto-hub-nav-row recto-hub-nav-editing ${depth ? "is-nested" : "is-root"}` });
			if (before) container.insertBefore(row, before);
			row.style.setProperty("--rc-nav-depth", String(depth));
			__recto_ui_brand.setChromeIcon(row.createSpan({ cls: "recto-hub-nav-folder", attr: { "aria-hidden": "true" } }), "folder");
			this.editNavName(row, "", async (name) => {
				const parts = await this.plugin.createRectoCollection(parentParts, name);
				if (parts) this.revealCollection(parts);
			});
		}

		beginCollectionRename(row, parts) {
			const name = row.querySelector(".recto-hub-nav-name");
			if (!name) return;
			name.empty();
			row.addClass("recto-hub-nav-editing");
			this.editNavName(name, parts[parts.length - 1], async (value) => {
				const checked = __recto_zotero_metadata.validateRectoCollectionName(value);
				if (checked.error) throw __recto_ui_i18n.createRectoUiError(checked.error);
				await this.relocateCollection(parts, [...parts.slice(0, -1), checked.name]);
			});
		}

		pickCollectionParent(parts) {
			const paths = this.plugin.listRectoCollectionPaths().filter(path => !__recto_zotero_metadata.isRectoCollectionWithin(path, parts)
				&& !__recto_zotero_metadata.sameRectoCollectionParts([path], [parts.slice(0, -1)]));
			openRectoCollectionPicker(this.app, {
				paths, allowTop: parts.length > 1,
				placeholder: __recto_ui_i18n.rectoUiText("collections.pickerParent"),
				actionLabel: __recto_ui_i18n.rectoUiText("collections.actionMove"),
				onChoose: (target) => void this.relocateCollection(parts, [...target, parts[parts.length - 1]])
					.catch(error => __recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("collections.failed")), { tone: "error" })),
			});
		}

		// 重命名/移动后，当前选中的分类与折叠状态跟着换到新路径。
		async relocateCollection(from, to) {
			const mapKey = key => {
				const parts = __recto_zotero_metadata.hubCollectionPathToParts(key);
				return parts.length && __recto_zotero_metadata.isRectoCollectionWithin(parts, from) ? __recto_zotero_metadata.getZoteroCollectionPathKey(__recto_zotero_metadata.replaceRectoCollectionPrefix(parts, from, to)) : key;
			};
			const selected = this.filters.collectionPath;
			const collapsed = [...this.collapsedPaths];
			const result = await this.plugin.relocateRectoCollection(from, to);
			if (!result) return;
			this.collapsedPaths = new Set(collapsed.map(mapKey));
			if (selected) this.filters.collectionPath = mapKey(selected);
			this.persistViewState();
			this.reload();
			this.revealCollection(to);
		}

		async deleteCollection(parts) {
			try {
				await this.plugin.deleteRectoCollection(parts);
				if (__recto_zotero_metadata.isRectoCollectionWithin(__recto_zotero_metadata.hubCollectionPathToParts(this.filters.collectionPath), parts)) {
					this.filters.collectionPath = "";
					this.reload();
				}
			} catch (error) {
				__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("collections.failed")), { tone: "error" });
			}
		}

		revealCollection(parts) {
			for (let depth = 1; depth < parts.length; depth++) this.collapsedPaths.delete(__recto_zotero_metadata.getZoteroCollectionPathKey(parts.slice(0, depth)));
			this.renderNav();
			const row = this.navEl.querySelector(`[data-hub-collection="${CSS.escape(__recto_zotero_metadata.getZoteroCollectionPathKey(parts))}"]`);
			if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
		}

		// 详情栏的分类：每条可点，跳到左栏对应分类，当前论文保持选中。
		renderCollectionRow(kv, entry) {
			kv.createSpan({ cls: "recto-hub-detail-key", text: __recto_ui_i18n.rectoUiText("hub.collection") });
			const cell = kv.createSpan({ cls: "recto-hub-detail-collections" });
			const paths = (entry.zoteroCollectionPathParts || []).length ? entry.zoteroCollectionPathParts : [];
			const targets = paths.length ? paths.map(parts => ({ key: __recto_zotero_metadata.getZoteroCollectionPathKey(parts), text: parts.join(" / ") }))
				: [{ key: __recto_settings_defaults.UNFILED_COLLECTION, text: __recto_settings_defaults.UNFILED_COLLECTION }];
			targets.forEach((target, index) => {
				if (index) cell.createSpan({ text: "；" });
				const link = cell.createSpan({ cls: "recto-hub-detail-link-text", text: target.text, attr: { role: "link", tabindex: "0" } });
				link.dataset.hubGotoCollection = target.key;
			});
		}

		gotoCollection(path) {
			if (this.pendingMode) this.setPendingMode(false);
			this.filters.collectionPath = path;
			if (this.filters.status === "recent") this.filters.status = "all";
			const parts = __recto_zotero_metadata.hubCollectionPathToParts(path);
			if (parts.length) this.revealCollection(parts); else this.renderNav();
			this.persistViewState();
			this.applyFilters({ preserveDetail: true });
		}

		// ── T107 拖入 PDF ────────────────────────────────────────────
		// 拖到列表区加入当前分类；拖到左栏分类的那一支在 handleNavDrop 里。
		handleMainDragOver(event) {
			if (this.dragIds || !__recto_library_intake.isRectoFileDrag(event)) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
			const parts = this.getQuickAddTarget();
			const count = [...(event.dataTransfer && event.dataTransfer.items || [])].filter(item => item.kind === "file").length;
			this.dropTextEl.setText(__recto_ui_i18n.rectoUiText(count > 1 ? "paperIntake.dropHintMany" : "paperIntake.dropHint", {
				target: parts.length ? parts[parts.length - 1] : __recto_ui_i18n.rectoUiText("paperIntake.unfiled"), count }));
			this.dropEl.toggleClass("is-hidden", false);
		}

		handleMainDragLeave(event) {
			if (!this.dropEl || this.dropEl.hasClass("is-hidden")) return;
			const next = event.relatedTarget;
			if (next && this.mainEl && this.mainEl.contains(next)) return;
			this.dropEl.toggleClass("is-hidden", true);
		}

		handleMainDrop(event) {
			if (this.dropEl) this.dropEl.toggleClass("is-hidden", true);
			if (this.dragIds || !__recto_library_intake.isRectoFileDrag(event)) return;
			event.preventDefault();
			event.stopPropagation();
			void this.addDroppedFiles(event.dataTransfer.files, this.getQuickAddTarget());
		}

		async addDroppedFiles(fileList, parts) {
			const files = [];
			for (const file of [...(fileList || [])]) {
				try { files.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }); }
				catch { files.push({ name: file.name, bytes: null }); }
			}
			if (!files.length) return;
			const target = parts.length ? parts[parts.length - 1] : __recto_ui_i18n.rectoUiText("paperIntake.unfiled");
			const destination = this.plugin.isPaperIntakeZoteroReady() && this.plugin.settings.paperIntakeDestination === "zotero" ? "zotero" : "local";
			let total = files.length;
			this.showHubBar(__recto_ui_i18n.rectoUiText("paperIntake.dropProgress", { done: 0, total }), { timeout: 0 });
			try {
				const report = await this.plugin.addPaperIntakeFiles(files, {
					collectionParts: parts.length ? [parts] : [], destination,
					onRows: rows => { total = rows.length; },
					onProgress: event => this.showHubBar(__recto_ui_i18n.rectoUiText("paperIntake.dropProgress", { done: Math.min(event.index + 1, total), total }), { timeout: 0 }),
				});
				if (!report) { this.hideCollectionUndo(); return; }
				this.showHubBar(__recto_library_intake.describePaperIntakeDropReport(report, target), { timeout: 8000 });
			} catch (error) {
				this.hideCollectionUndo();
				__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("paperIntake.failed")), { tone: "error" });
			}
		}

		isContextActionBusy(recordIds, action) {
			if (["convert", "translate", "delete"].includes(action) && recordIds.some(id => this.plugin.hubTaskRequests?.has(id))) return true;
			const entries = recordIds.map(id => this.entries.find(entry => entry.recordId === id) || { recordId: id });
			const reimportIds = new Set(this.plugin.hubReimportRecordIds || []);
			if (this.plugin.settings?.paperReimport?.recordId) reimportIds.add(this.plugin.settings.paperReimport.recordId);
			return __recto_hub_model.isHubContextActionBlocked(entries, action, {
				processing: !!this.processActionRunning || (action === "delete" && !!this.plugin.activeOperation),
				locks: this.plugin.hubContextActionLocks,
				reimportIds,
				localRecordIds: new Set([...(this.plugin.hubContextActionRecords?.values() || [])].flat()),
			});
		}

		acquireContextAction(recordIds, action) {
			if (this.isContextActionBusy(recordIds, action)) return null;
			const entries = recordIds.map(id => this.entries.find(entry => entry.recordId === id) || { recordId: id });
			const keys = __recto_hub_model.getHubContextActionLockKeys(entries, action);
			const locks = this.plugin.hubContextActionLocks ||= new Set();
			const records = this.plugin.hubContextActionRecords ||= new Map();
			const token = Symbol(action);
			for (const key of keys) locks.add(key);
			if (!keys.includes("process")) records.set(token, recordIds);
			return () => { for (const key of keys) locks.delete(key); records.delete(token); };
		}

		async runContextAction(recordIds, action, options = {}) {
			const release = this.acquireContextAction(recordIds, action);
			if (!release) return;
			this.contextActionCount = (this.contextActionCount || 0) + 1;
			this.contextActionRunning = true; // Feedback only; each action has its own conflict guard.
			this.closeContextMenu();
			try {
				if (action.startsWith("flag:")) this.refreshPaperFlags(recordIds);
				await this.yieldForActionFeedback();
				// Snapshot menu targets, then refresh their artifacts; later selection never changes the action's scope.
				const current = new Map((options.cachedEntries ? this.entries : this.plugin.getHubEntries(recordIds)).map(entry => [entry.recordId, entry]));
				const entries = recordIds.map(id => current.get(id)).filter(Boolean);
				if (entries.length !== recordIds.length) throw new Error("record-missing");
				if (action === "copy:link" || action === "copy:citation") await this.plugin.copyHubPaperReferences(entries, action.slice(5));
				else if (action.startsWith("copy:bib:") || action.startsWith("copy:export:")) await this.plugin.copyHubPaperCitations(entries, action.split(":")[2]);
				else if (action === "cite:fill") await this.fillCitationMetadata(recordIds);
				else if (action === "rename") this.plugin.openPaperRenameModal(entries.map(entry => entry.recordId), { single: entries.length === 1 });
				else if (action.startsWith("copy:")) await this.plugin.copyHubContextFiles(entries, action.slice(5));
				else if (action.startsWith("reveal:")) await this.plugin.revealHubPaperFolder(entries, action === "reveal:system");
				else if (action.startsWith("status:")) await this.plugin.setHubReadingStatus(entries, action.slice(7));
				else if (action.startsWith("flag:")) {
					const [, operation, flag] = action.split(":");
					await this.plugin.setHubPaperFlags(entries, operation === "clear" ? "clear" : flag, operation === "add");
				}
				else await this.handleProcessAction(action, entries);
			} catch {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(action.startsWith("status:") ? "hub.context.statusFailed" : action.startsWith("flag:") ? "hub.flags.failed" : "hub.context.failed"), { tone: "error" });
			} finally {
				release();
				this.contextActionRunning = --this.contextActionCount > 0;
				if (action.startsWith("flag:")) this.refreshPaperFlags(recordIds);
			}
		}

		yieldForActionFeedback() {
			// Close menus / paint busy controls before any synchronous filesystem work.
			// The timeout also releases actions in a hidden or closing owner window.
			return new Promise(resolve => {
				const win = this.rootEl?.ownerDocument?.defaultView;
				let frame;
				const finish = () => { clearTimeout(timer); if (frame) win.cancelAnimationFrame(frame); resolve(); };
				const timer = setTimeout(finish, 100);
				if (win?.requestAnimationFrame) frame = win.requestAnimationFrame(() => setTimeout(finish, 0));
				else { clearTimeout(timer); setTimeout(resolve, 0); }
			});
		}

		handleListKeydown(event) {
			// 列头从 listEl 的**兄弟**变成了它的**孩子**（T86-A 第四轮），键盘事件因此会往这儿冒泡。
			// 列头单元格挂着 tabindex=0，不挡的话在排序列头上按 Enter 会既排序又打开当前选中的论文。
			if (event.target && event.target.closest && event.target.closest(".recto-hub-head")) return;
			if (event.target && event.target.closest && event.target.closest("[data-hub-pending-row]")) {
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				this.setPendingMode(true);
				return;
			}
			if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
				if (event.target?.closest?.("input, textarea, [contenteditable=true], .recto-hub-empty")) return;
				this.handleListContextMenu(event);
				return;
			}
			// 空态里的按钮同样住在 listEl 里，而它们是真 <button>——Enter 的默认动作就是那一下 click。
			// 下面「按选中行动作」的分支会无条件 preventDefault 把它吃掉（列表这时是空的，那些分支
			// 一件事也做不成），于是键盘用户按 Enter 毫无反应。这一档空态才有，挡掉最省事。
			if (event.target && event.target.closest && event.target.closest(".recto-hub-empty")) return;
			// 焦点在阅读状态圆点上时，Enter / Space 必须作用于**这个圆点所属的行**。
			// 圆点是 span + role="button" + tabindex="0"，而 span 没有原生 Enter/Space 激活，
			// 事件会一路冒泡到列表容器、落进下面的 getSelectedEntry() 分支；而点圆点又不会把该行
			// 设为选中（handleListClick 里 stopPropagation），于是焦点行与选中行经常不是同一行——
			// 净效果是键盘用户按一下就打开或改掉**另一篇**论文，且没有任何提示。这一段就是圆点
			// 缺失的那个激活实现，必须排在所有按选中行动作的分支之前。只截 role="button" 该认的
			// 这两个键——方向键等照常落到下面的列表导航，否则焦点停在圆点上时整个列表就走不动了。
			const toggle = event.key === "Enter" || event.key === " "
				? (event.target && event.target.closest ? event.target.closest("[data-hub-status-toggle]") : null)
				: null;
			if (toggle) {
				event.preventDefault();
				void this.cycleStatus(toggle.dataset.hubStatusToggle);
				return;
			}
			if ((event.ctrlKey || event.metaKey) && (event.key === "a" || event.key === "A")) {
				event.preventDefault();
				this.setSelection(this.visible.map(entry => entry.recordId), this.selectedRecordId);
				return;
			}
			if ((event.ctrlKey || event.metaKey) && !event.shiftKey && (event.key === "z" || event.key === "Z") && this.collectionUndo) {
				event.preventDefault();
				void this.undoCollectionChange();
				return;
			}
			if (event.key === "Escape") {
				if (this.selectedIds.size <= 1) return;
				event.preventDefault();
				this.setSelection(this.selectedRecordId ? [this.selectedRecordId] : [], this.selectedRecordId);
				return;
			}
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				this.moveSelection(event.key === "ArrowDown" ? 1 : -1, event.shiftKey);
				return;
			}
			// T86-B：整段跳与翻页。moveSelection 的夹取（0 … length-1）本来就在，所以这两条只是
			// 换一个 step，不需要另一条路径；Shift 连选也是同一个 extend 参数，白送。
			if (event.key === "Home" || event.key === "End") {
				event.preventDefault();
				this.moveSelection(event.key === "End" ? this.visible.length : -this.visible.length, event.shiftKey);
				return;
			}
			if (event.key === "PageDown" || event.key === "PageUp") {
				event.preventDefault();
				this.moveSelection(event.key === "PageDown" ? __recto_hub_model.HUB_KEYBOARD_PAGE_STEP : -__recto_hub_model.HUB_KEYBOARD_PAGE_STEP, event.shiftKey);
				return;
			}
			// 单栏下键盘进详情的路。左右键此前没有任何绑定，所以在宽档是纯增量——
			// 那边详情栏与列表同屏，右键只是把焦点送过去，也说得通。
			if (event.key === "ArrowRight") {
				event.preventDefault();
				this.setActivePane("detail", { focus: true });
				return;
			}
			if (event.key === "Delete") {
				event.preventDefault();
				void this.deleteSelectedRecords();
				return;
			}
			if (event.key === "Enter") {
				event.preventDefault();
				const entry = this.getSelectedEntry();
				if (entry) void this.plugin.openHubPaper(entry, "auto");
				return;
			}
			if (event.key === " ") {
				const entry = this.getSelectedEntry();
				if (!entry) return;
				event.preventDefault();
				void this.cycleStatus(entry.recordId);
			}
		}

		moveSelection(step, extend) {
			if (!this.visible.length) return;
			const from = this.visible.findIndex(entry => entry.recordId === this.selectedRecordId);
			// 一行都没选中时的起点：往下走从 -1 起算，End 才会落到最后一行而不是第一行；
			// 往上走仍从 0 起算，夹取之后就是第一行——↑↓ 的现有行为一字不变（step ±1 时两种起点
			// 算出来都是 0）。
			const base = from >= 0 ? from : (step > 0 ? -1 : 0);
			const next = Math.max(0, Math.min(this.visible.length - 1, base + step));
			const target = this.visible[next];
			if (!target) return;
			// 列表是分块渲染的，键盘可能走到还没渲染的行；先把它补出来再滚过去。
			for (let i = 0; this.renderedCount <= next && i < __recto_hub_model.HUB_KEYBOARD_CHUNK_LIMIT; i++) this.appendListChunk();
			if (extend) {
				const anchor = this.anchorRecordId || this.selectedRecordId || target.recordId;
				const range = __recto_hub_progress.resolveHubRangeSelection(this.visible, anchor, target.recordId);
				this.setSelection(range.length ? range : [target.recordId], target.recordId);
			} else {
				this.setSelection([target.recordId], target.recordId, { anchor: target.recordId });
			}
			const row = this.findRowEl(target.recordId);
			if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
		}

		handleListDoubleClick(event) {
			// 切阅读状态要连点（未读→在读→已读），第二下会被判成双击；圆点上的双击不能打开论文。
			if (event.target && event.target.closest && event.target.closest("[data-hub-status-toggle]")) return;
			const recordId = this.findRecordId(event.target);
			if (!recordId) return;
			const entry = this.visible.find(item => item.recordId === recordId);
			if (entry) void this.plugin.openHubPaper(entry, "auto");
		}

		handleNavClick(event) {
			if (event.target && event.target.closest && event.target.closest("input")) return;
			const toggle = event.target && event.target.closest ? event.target.closest("[data-hub-toggle]") : null;
			if (toggle) {
				event.stopPropagation();
				const path = toggle.dataset.hubToggle;
				if (this.collapsedPaths.has(path)) this.collapsedPaths.delete(path);
				else this.collapsedPaths.add(path);
				const expanded = !this.collapsedPaths.has(path);
				toggle.setAttribute("aria-expanded", String(expanded));
				__recto_ui_brand.syncHubNavFolderArt(toggle, expanded);
				toggle.setAttribute("aria-label", __recto_ui_i18n.rectoUiText(expanded ? "hub.collapseCollection" : "hub.expandCollection", { name: toggle.dataset.hubCollectionName }));
				const children = toggle.closest(".recto-hub-nav-branch").querySelector(".recto-hub-nav-children");
				children.toggleClass("is-collapsed", !expanded);
				children.inert = !expanded;
				this.persistViewState();
				return;
			}
			const row = event.target && event.target.closest ? event.target.closest(".recto-hub-nav-row, .recto-hub-nav-chip") : null;
			if (!row || !row.dataset) return;
			// 从待补 PDF 点回分类：直接进那个分类，不按「再点一次取消」处理。
			const leavingPending = !!this.pendingMode;
			if (leavingPending) this.setPendingMode(false);
			// 两个维度互不清除（AND）：点文件夹不动阅读状态，点阅读状态也不跳出文件夹。
			// 生效中的条件全部摆在面包屑里，用户不会再以为「只有高亮那个在筛」。
			if (row.dataset.hubCollection !== undefined) {
				this.filters.collectionPath = !leavingPending && this.filters.collectionPath === row.dataset.hubCollection
					? ""
					: row.dataset.hubCollection;
				// 点分类即退出「最近」（T86-C 第四轮）。它是独立分类模式，不和分类叠加——
				// 不退的话点完分类看到的是「最近 ∩ 这个分类」，通常是空的，而用户以为自己在看分类。
				if (this.filters.status === "recent") this.filters.status = "all";
			} else if (row.dataset.hubLibrary !== undefined) {
				// T120：全库根只退出分类（同样退出「最近」），不动阅读状态与转换筛选。
				this.filters.collectionPath = "";
				if (this.filters.status === "recent") this.filters.status = "all";
			} else if (row.dataset.hubFlag !== undefined) {
				// T155：只动标记这一维，再点一次取消。「最近」是独立模式，点标记即退出它（同点分类）。
				const next = row.dataset.hubFlag;
				this.filters.flag = !leavingPending && this.filters.flag === next ? "" : next;
				if (this.filters.status === "recent") this.filters.status = "all";
			} else if (row.dataset.hubStatus !== undefined) {
				// 只动阅读状态这一维。
				// T120：没有「全部论文」行了，再点一次已选中的状态即取消，与分类行同一规矩。
				const next = row.dataset.hubStatus || "all";
				this.filters.status = !leavingPending && this.filters.status === next ? "all" : next;
				// 「最近」不是这一列里的第五个筛选项，是一个**独立分类模式**（T86-C 第四轮，
				// 用户拍板从「可叠加」改过来）：进它就把分类、转换筛选、搜索词一并清空，只留
				// 「我操作过的，从新到旧」。理由是这一档通常只剩十几篇，而分类与转换筛选都是
				// 跨会话记住的——上周选的条件还在，点进来十有八九是空列表，而用户以为功能坏了。
				// 退出路径在上面那条分支：点任何分类即退出。**不做正反序开关**——「只看最近
				// 以前的」不是任何人会提的问题。
				if (this.filters.status === "recent") {
					this.filters.sort = "recent";
					this.filters.descending = true;
					this.filters.collectionPath = "";
					this.filters.conversion = "all";
					this.filters.flag = "";
					this.filters.query = "";
					if (this.searchInput) this.searchInput.value = "";
				}
			}
			this.selectedRecordId = "";
			this.selectedIds.clear();
			this.syncNavState();
			// 选中一个分类就收起抽屉（折叠三角走上面那条早退分支，不受影响）。
			this.setNavOpen(false);
			this.applyFilters();
		}

		handleHeadClick(event) {
			// 先检测是否点的是标题模式切换按钮（不触发排序）
			const modeBtn = event.target && event.target.closest
				? event.target.closest("[data-hub-title-mode]")
				: null;
			if (modeBtn) {
				event.stopPropagation();
				this.titleMode = this.titleMode === "translated" ? "original" : "translated";
				this.renderHead();
				// 只改已有行的标题格，不重画列表——顺序按原文排，切中/英对得上号；
				// 重画会把滚动位置和已渲染的分块一起丢掉。
				this.updateRowTitles();
				return;
			}
			const cell = event.target && event.target.closest ? event.target.closest("[data-hub-sort]") : null;
			if (!cell) return;
			const key = cell.dataset.hubSort;
			if (this.filters.sort === key) this.filters.descending = !this.filters.descending;
			else {
				this.filters.sort = key;
				this.filters.descending = !!__recto_hub_model.HUB_SORT_DEFAULT_DESC[key];
			}
			this.applyFilters();
		}

		handleDetailClick(event) {
			const target = event.target;
			const closest = (selector) => (target && target.closest ? target.closest(selector) : null);
			const pane = closest("[data-hub-pane]");
			if (pane) {
				this.setActivePane(pane.dataset.hubPane);
				return;
			}
			if (closest("[data-hub-abstract-toggle]")) {
				this.abstractExpanded = !this.abstractExpanded;
				this.renderDetail();
				return;
			}
			const authorsToggle = closest("[data-hub-authors-toggle]");
			if (authorsToggle) {
				this.authorsExpanded = !this.authorsExpanded;
				this.renderDetail();
				return;
			}
			const citeFill = closest("[data-hub-cite-fill]");
			if (citeFill) {
				void this.runContextAction([citeFill.dataset.hubCiteFill], "cite:fill");
				return;
			}
			const cite = closest("[data-hub-cite]");
			if (cite) {
				void this.runContextAction([cite.dataset.hubCite], "copy:bib:default");
				return;
			}
			const gotoCollection = closest("[data-hub-goto-collection]");
			if (gotoCollection) {
				this.gotoCollection(gotoCollection.dataset.hubGotoCollection);
				return;
			}
			const openUrl = closest("[data-hub-open-url]");
			if (openUrl) {
				try {
					this.plugin.openExternalUrl(openUrl.dataset.hubOpenUrl);
				} catch (error) {
					__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("hub.linkFailed")), { tone: "error" });
				}
				return;
			}
			const process = closest("[data-hub-process]");
			if (process) {
				this.handleProcessAction(process.dataset.hubProcess);
				return;
			}
			const button = closest("[data-hub-action]");
			if (!button) return;
			const entry = this.getSelectedEntry();
			if (!entry) return;
			void this.plugin.openHubPaper(entry, button.dataset.hubAction);
		}

		handleProcessAction(action, entries = this.getSelectedEntries()) {
			if (action === "delete") {
				return this.deleteSelectedRecords(entries);
			}
			if (action !== "convert" && action !== "translate") return;
			// T151（用户拍板）：登录挪到第一次点「转换 / 翻译」时。没登录就在这一刻带去登录，登录完接着处理这几篇；
			// 原来只弹一句「请先登录」，用户还得自己去找账号入口，回来再点一次。
			if (typeof this.plugin.hasBackendAccountSession === "function" && !this.plugin.hasBackendAccountSession()
				&& typeof this.plugin.promptRectoSignInForTask === "function") {
				return this.plugin.promptRectoSignInForTask(() => this.handleProcessAction(action, entries), { action });
			}
		if (action === "convert") {
			const pending = entries.filter(entry => entry.conversionStatus !== "converted");
			if (!pending.length) {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.allConverted"), { tone: "attention" });
				return;
			}
			const intake = this.plugin.runHubTaskIntake("convert", pending, (ids, operation, options) => this.plugin.runHubBatchForRecords(ids, { ...options, requestTranslation: false, operation }));
			// T160：第一次转换（或导览正等着这一下）就演「开始转换了 · 进度看右下角」。
			if (typeof this.plugin.noteRectoConversionStarted === "function") this.plugin.noteRectoConversionStarted(pending.map(entry => entry.recordId), intake);
			return intake;
		}
		// T81-S：待译 = 未转换的 + 已转换但没译文的。已有译文的直接排除，不重复计费。
		const target = this.plugin.settings?.documentLanguages?.translationTarget?.id;
		const pending = entries.filter(entry => target ? !entry.translations?.some(record => record.targetLanguage.id === target) : entry.conversionStatus !== "converted" || !entry.hasTranslation);
		if (!pending.length) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.allTranslated"), { tone: "attention" });
			return;
		}
		return this.plugin.runHubTaskIntake("translate", pending, (ids, operation, options) => this.plugin.runHubTranslateForRecords(ids, { ...options, operation }));
	}

		// T132：Hub 的删除入口（详情栏、批量面板、右键、Delete 键）。单篇、多篇都确认一次，二选一：
		// 删除论文（整夹进回收站，Zotero 论文不再同步）或只清空转换结果（原 T88-G-T「重新导入」）。
		// 取代 T84-F「单篇删除零确认」：删除现在会连笔记一起移走，必须让用户看一眼。
		async deleteSelectedRecords(entries = this.getSelectedEntries()) {
			if (!entries.length) return;
			if (entries.some(entry => this.plugin.hubTaskRequests?.has(entry.recordId))) {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("reimport.taskRunning"), { tone: "attention" }); return;
			}
			return this.withProcessButtonsDisabled(async () => {
				const count = entries.length;
				const fromZotero = entries.filter(entry => !__recto_library_intake.isLocalPaperRecord(this.plugin.folderMap?.[entry.recordId], entry.recordId)).length;
				const choice = await this.plugin.openDecision(() => ({
					title: __recto_ui_i18n.rectoUiText(count > 1 ? "batch.deleteTitle" : "hub.deleteTitle", { count }),
					intro: count > 1 ? __recto_ui_i18n.rectoUiText("batch.deleteIntro", { count }) : __recto_hub_model.localizeHubTitle(entries[0].titleOriginal),
					// 说明只留一句（用户 2026-11-22：确认框文字从简）；按钮名本身说明了两种做法。
					details: count > 1 ? [
						...entries.slice(0, 5).map(entry => __recto_hub_model.localizeHubTitle(entry.titleOriginal)),
						count > 5 ? __recto_ui_i18n.rectoUiText("batch.deleteMore", { count: count - 5 }) : "",
					] : [],
					note: __recto_ui_i18n.rectoUiText(fromZotero ? "batch.deleteDescZotero" : "batch.deleteDesc"),
					actions: [
						{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false },
						{ label: __recto_ui_i18n.rectoUiText("batch.resetAction"), value: "reset" },
						{ label: __recto_ui_i18n.rectoUiText(count > 1 ? "batch.deleteAction" : "hub.deleteAction", { count }), value: "remove", warning: true },
					],
				}));
				const ids = entries.map(entry => entry.recordId);
				if (choice === "remove") await this.plugin.removePaperRecords(ids);
				else if (choice === "reset") await this.plugin.deletePaperRecords(ids);
			}, { action: "delete", recordIds: entries.map(entry => entry.recordId) });
		}

	// Reimport changes local artifacts; keep its destructive-action guard separate from cloud intake.
	withProcessButtonsDisabled(run, options = {}) {
		if (this.processActionRunning) return Promise.resolve();
		const reimportIds = options.action === "delete" ? options.recordIds || [] : [];
		const localRecords = new Set([...(this.plugin.hubContextActionRecords?.values() || [])].flat());
		if (reimportIds.some(id => localRecords.has(id) || this.plugin.hubReimportRecordIds?.has(id)
			|| this.plugin.settings?.paperReimport?.recordId === id)) return Promise.resolve();
		if (reimportIds.length) {
			this.plugin.hubReimportRecordIds ||= new Set();
			for (const id of reimportIds) this.plugin.hubReimportRecordIds.add(id);
		}
		this.processActionRunning = true;
		const sync = () => {
			for (const button of this.detailEl.findAll(".recto-hub-process button, button[data-hub-process]")) button.disabled = !!this.processActionRunning;
		};
		sync();
		return Promise.resolve()
			.then(run)
			.catch(error => { __recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error), { tone: "error" }); })
			.finally(() => {
				for (const id of reimportIds) this.plugin.hubReimportRecordIds.delete(id);
				this.processActionRunning = false;
				sync();
			});
	}

		// ── T142 公开扩展点（docs/EXTENDING.md §5）────────────────────────
		// 给扩展的论文一律是 papers.jsonl 条目的拷贝。整库条目每次 reload 只算一次：详情栏会在后台
		// 反复重画，每画一次都重建索引太贵。reload 与原地改阅读状态时作废。
		getPublicPaperRecords() {
			if (!this.publicRecordCache) {
				try { this.publicRecordCache = new Map(this.plugin.getPaperJsonlEntries().map(entry => [entry.record_id, entry])); }
				catch (error) {
					console.warn("Recto: paper records unavailable for extensions", __recto_diagnostics.getSanitizedErrorMessage(error));
					this.publicRecordCache = new Map();
				}
			}
			return this.publicRecordCache;
		}

		getPublicSelection() {
			if (this.isBatchMode()) return this.visible.filter(entry => this.selectedIds.has(entry.recordId)).map(entry => entry.recordId);
			return this.selectedRecordId && this.getSelectedEntry() ? [this.selectedRecordId] : [];
		}

		publishSelection() {
			const ids = this.getPublicSelection();
			const key = JSON.stringify(ids);
			if (key === (this.publishedSelectionKey || "[]")) return;
			this.publishedSelectionKey = key;
			__recto_library_public_api.emitRectoHubSelectionChanged(this.app.workspace, ids);
		}

		// 扩展区块排在详情栏最底部，不把阅读、转换这些主按钮往下挤。每块各自兜错：一块出错只在
		// 它自己的位置显示一行提示，其余详情照常。异步渲染用 context.isCurrent() 判断是否已被换掉。
		renderExtensionSections(entry) {
			const sections = this.plugin.publicExtensions?.detailSections || [];
			if (!sections.length) return;
			const record = this.getPublicPaperRecords().get(entry.recordId);
			if (!record) return;
			const token = this.extensionRenderToken = (this.extensionRenderToken || 0) + 1;
			for (const section of sections.slice()) {
				const el = this.detailEl.createEl("section", { cls: "recto-hub-extension" });
				el.dataset.rectoExtension = section.id;
				if (section.title) el.createDiv({ cls: "recto-hub-extension-title" }).createSpan({ text: section.title });
				const body = el.createDiv({ cls: "recto-hub-extension-body" });
				const context = Object.freeze({ isCurrent: () => token === this.extensionRenderToken && body.isConnected });
				__recto_library_public_api.runRectoExtensionCallback(section.id, () => section.render(body, __recto_library_public_api.cloneRectoPublicValue(record), context), () => {
					if (!body.isConnected) return;
					body.empty();
					body.createDiv({ cls: "recto-hub-extension-error", text: __recto_ui_i18n.rectoUiText("hub.extension.failed", { name: section.title || section.id }) });
				});
			}
		}

		// 扩展菜单项自成一组，放在「重命名 / 删除」之上：危险操作始终留在菜单最底部。
		// when 必须同步返回 true 才显示；它抛错就当不显示。
		appendExtensionMenuItems(menu, ids) {
			const items = this.plugin.publicExtensions?.menuItems || [];
			if (!items.length) return;
			const records = this.getPublicPaperRecords();
			const papers = ids.map(id => records.get(id)).filter(Boolean);
			if (!papers.length) return;
			let added = false;
			for (const item of items.slice()) {
				let visible = !item.when;
				if (item.when) __recto_library_public_api.runRectoExtensionCallback(item.id, () => { visible = item.when(__recto_library_public_api.cloneRectoPublicValue(papers)) === true; });
				if (!visible) continue;
				menu.addItem(menuItem => {
					menuItem.setTitle(item.title).onClick(() => {
						__recto_library_public_api.runRectoExtensionCallback(item.id, () => item.onClick(__recto_library_public_api.cloneRectoPublicValue(papers)),
							() => __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.extension.failed", { name: item.title }), { tone: "error" }));
					});
					if (item.icon) menuItem.setIcon(item.icon);
				});
				added = true;
			}
			if (added) menu.addSeparator();
		}

		// api.revealInHub：清掉会把这篇筛掉的条件，退出待补视图，选中并滚到这一行。
		revealRecord(recordId) {
			if (!this.entries.some(entry => entry.recordId === recordId)) return false;
			if (this.pendingMode) this.setPendingMode(false);
			if (!this.visible.some(entry => entry.recordId === recordId)) this.clearHubFilter("all");
			const index = this.visible.findIndex(entry => entry.recordId === recordId);
			if (index < 0) return false;
			while (this.renderedCount <= index && this.renderedCount < this.visible.length) this.appendListChunk();
			this.setSelection([recordId], recordId, { anchor: recordId });
			const row = this.findRowEl(recordId);
			if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
			return true;
		}

		async cycleStatus(recordId) {
			const entry = this.entries.find(item => item.recordId === recordId);
			if (!entry || !entry.readingKey) return;
			const release = this.acquireContextAction([recordId], "status:cycle");
			if (!release) return;
			if (!this.pendingStatusIds) this.pendingStatusIds = new Set();
			this.pendingStatusIds.add(recordId);
			const sync = () => this.findRowEl(recordId)?.querySelector("[data-hub-status-toggle]")?.setAttribute("aria-busy", String(this.pendingStatusIds.has(recordId)));
			sync();
			try {
				await this.yieldForActionFeedback();
				const next = await this.plugin.cycleReadingStatusByKey(entry.readingKey);
				if (!next) return;
				entry.readingStatus = next;
				this.publicRecordCache = null;
				this.renderNav();
				// 只在按阅读状态筛选（这条可能要离开列表）或按状态排序时才重排；
				// 否则原地改这一个圆点就够了，不必重画列表把滚动位置丢掉。
				if (this.filters.status !== "all" || this.filters.sort === "status") {
					this.applyFilters();
					return;
				}
				const row = this.findRowEl(recordId);
				if (row) row.dataset.rectoReadingStatus = next;
				const dot = row ? row.querySelector("[data-hub-status-toggle]") : null;
				if (dot) {
					dot.className = `recto-hub-dot is-${next}`;
					dot.setAttribute("aria-label", __recto_ui_i18n.rectoUiText(`hub.status.${next}`));
					dot.setAttribute("title", __recto_ui_i18n.rectoUiText("hub.statusToggle", { status: __recto_ui_i18n.rectoUiText(`hub.status.${next}`) }));
				}
				if (!this.isBatchMode()) this.renderDetail();
			} catch { __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.context.statusFailed"), { tone: "error" }); }
			finally { release(); this.pendingStatusIds.delete(recordId); sync(); }
		}
	};
}

Object.defineProperty(module.exports, "rectoCollectionPickerClass", {
	enumerable: true,
	configurable: true,
	get() { return rectoCollectionPickerClass; },
	set(value) { rectoCollectionPickerClass = value; },
});
Object.defineProperty(module.exports, "openRectoCollectionPicker", {
	enumerable: true,
	configurable: true,
	get() { return openRectoCollectionPicker; },
});
Object.defineProperty(module.exports, "createRectoHubViewClass", {
	enumerable: true,
	configurable: true,
	get() { return createRectoHubViewClass; },
});