import { getPref } from "../../utils/prefs";
import {
  formatBoxesForCopy,
  formatFormulaBoxForCopy,
  formatTableBoxForCopy,
} from "../copyFormatter";
import { safeReaderOverlayCleanup } from "./diagnostics";
import {
  createReaderToolbarIconDataURI,
  getReaderToolbarClearSelectionSVG,
  getReaderToolbarCopySelectionSVG,
} from "../readerToolbar/assets";
import { readerOverlayString, showReaderOverlayNotice } from "./notice";
import { copyBoxImageFromStorage, copyText, isImageCopyBox } from "./copy";
import { setBoxSelectedClass, selectBoxRange } from "./selection";
import type {
  NormalizedBox,
  OverlayMode,
  ReaderOverlayBoxStyle,
  ReaderOverlaySelectionOptions,
} from "./types";
import type { TableCopyFormat, TableCopyTextFormat } from "../domain";

const ACTIVE_BOX_ACTIONS_CLASS = "mineru-copy-box-actions-active";
const SELECT_PANEL_TOP_GUARD_PX = 80;
const VIEWPORT_EDGE_GUARD_PX = 8;
const selectPanelCloseHandlerDocs = new WeakSet<Document>();
const selectPanelOptionsByDoc = new WeakMap<
  Document,
  ReaderOverlaySelectionOptions
>();
const HORIZONTAL_PLACEMENT_CLASSES = [
  "mineru-copy-toolbar-shift-right",
  "mineru-copy-toolbar-shift-left",
  "mineru-copy-select-panel-right",
  "mineru-copy-select-panel-left",
] as const;

/** 把归一化 bbox 转成可直接赋给 DOM style 的百分比定位样式。 */
export function computeBoxStyle(box: NormalizedBox): ReaderOverlayBoxStyle {
  return {
    left: `${formatPercent(box.bbox.x)}`,
    top: `${formatPercent(box.bbox.y)}`,
    width: `${formatPercent(box.bbox.width)}`,
    height: `${formatPercent(box.bbox.height)}`,
  };
}

/** 根据当前 boxes 和 mode 构建完整 overlay root。 */
export function buildReaderOverlayRoot(
  doc: Document,
  boxes: NormalizedBox[],
  mode: Exclude<OverlayMode, "off">,
  selectionOptions: ReaderOverlaySelectionOptions = {},
): HTMLDivElement {
  const root = doc.createElement("div");
  root.className = `mineru-copy-overlay-root mineru-copy-mode-${mode}`;
  root.classList.toggle(
    "mineru-copy-has-selection",
    (selectionOptions.selectedRawIndexes?.size ?? 0) > 0,
  );
  const selectableRawIndexes = [
    ...(selectionOptions.selectableRawIndexes ?? []),
  ];
  const rangeSelectableRawIndexes = [
    ...(selectionOptions.rangeSelectableRawIndexes ?? []),
  ];

  for (const page of groupBoxesByPage(boxes)) {
    const layer = doc.createElement("div");
    layer.className = "mineru-copy-page-layer";
    layer.dataset.pageNumber = String(page.page);

    for (const box of getRenderablePageBoxes(page.boxes)) {
      if (!selectableRawIndexes.includes(box.rawIndex)) {
        selectableRawIndexes.push(box.rawIndex);
      }
      if (
        isRangeSelectableBox(box) &&
        !rangeSelectableRawIndexes.includes(box.rawIndex)
      ) {
        rangeSelectableRawIndexes.push(box.rawIndex);
      }
      layer.append(createBoxElement(doc, box, selectionOptions));
    }
    root.append(layer);
  }
  selectionOptions.selectableRawIndexes = selectableRawIndexes;
  selectionOptions.rangeSelectableRawIndexes = rangeSelectableRawIndexes;
  root.dataset.selectableRawIndexes = selectableRawIndexes.join(",");
  root.dataset.rangeSelectableRawIndexes = rangeSelectableRawIndexes.join(",");

  return root;
}

/** Shift 范围选择默认跳过页眉、页脚、页码等页面装饰 box。 */
function isRangeSelectableBox(box: NormalizedBox): boolean {
  return !isPageDecorationBoxType(box.type);
}

function isPageDecorationBoxType(type: string): boolean {
  const normalizedType = type.trim().toLowerCase();
  return (
    normalizedType === "page_number" ||
    normalizedType === "page_header" ||
    normalizedType === "header" ||
    normalizedType === "page_footer" ||
    normalizedType === "footer"
  );
}

/** 安全移除 overlay root，兼容 dead object teardown。 */
export function removeReaderOverlayRoot(root: Element | null): void {
  safeReaderOverlayCleanup(() => root?.remove());
}

/** 创建单个 box 的 DOM 节点，并挂载选择与复制交互。 */
export function createBoxElement(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): HTMLDivElement {
  const element = doc.createElement("div");
  element.className = "mineru-copy-box";
  element.dataset.rawIndex = String(box.rawIndex);
  element.dataset.mineruBoxType = box.type;
  Object.assign(element.style, computeBoxStyle(box));
  setBoxSelectedClass(
    element,
    selectionOptions.selectedRawIndexes?.has(box.rawIndex) ?? false,
  );
  element.addEventListener("mousedown", (event) => {
    const mouseEvent = event as MouseEvent;
    if (!mouseEvent.shiftKey && !mouseEvent.ctrlKey) {
      return;
    }

    mouseEvent.preventDefault();
    mouseEvent.stopPropagation();
  });
  element.addEventListener("click", (event) => {
    const mouseEvent = event as MouseEvent;
    if (!mouseEvent.shiftKey && !mouseEvent.ctrlKey) {
      return;
    }

    mouseEvent.preventDefault();
    mouseEvent.stopPropagation();
    const selectedRawIndexes = selectionOptions.selectedRawIndexes;
    if (!selectedRawIndexes) {
      return;
    }

    if (mouseEvent.shiftKey) {
      selectBoxRange(box.rawIndex, selectionOptions);
    } else if (selectedRawIndexes.has(box.rawIndex)) {
      selectedRawIndexes.delete(box.rawIndex);
    } else {
      selectedRawIndexes.add(box.rawIndex);
    }
    selectionOptions.setSelectionAnchorRawIndex?.(box.rawIndex);
    setBoxSelectedClass(element, selectedRawIndexes.has(box.rawIndex));
    selectionOptions.onSelectionChange?.();
  });
  element.append(
    createBoxLabel(doc, box),
    createBoxActions(doc, box, selectionOptions),
  );
  return element;
}

/** 为 box 渲染顶部标签。 */
export function createBoxLabel(
  doc: Document,
  box: NormalizedBox,
): HTMLSpanElement {
  const label = doc.createElement("span");
  label.className = "mineru-copy-box-label";
  label.textContent = formatBoxTypeLabel(box.type);
  return label;
}

/** 为 box 渲染复制动作区域，公式与普通文本走不同按钮集合。 */
export function createBoxActions(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions = {},
): HTMLDivElement {
  const actions = doc.createElement("div");
  actions.className =
    "mineru-copy-box-actions mineru-copy-toolbar-below mineru-copy-select-panel-above";
  actions.dataset.rawIndex = String(box.rawIndex);

  const toolbar = doc.createElement("div");
  toolbar.className = "mineru-copy-box-toolbar";
  toolbar.addEventListener("mousedown", stopOverlayActionEvent);
  toolbar.addEventListener("click", stopOverlayActionEvent);
  const copyControl = createToolbarCopyControl(doc, box, selectionOptions);
  bindCopyMenuActiveState(copyControl, doc, actions, box, selectionOptions);
  toolbar.append(
    copyControl,
    createToolbarDivider(doc),
    createToolbarButton(doc, {
      action: "select-copy",
      className: "mineru-copy-toolbar-button-select",
      label: readerOverlayString("reader-select-copy-box", "Select copy"),
      onClick: () => {
        if (!getSelectableBoxText(box).trim()) {
          showReaderOverlayNotice("reader-copy-text-missing");
          return;
        }
        closeOpenSelectPanels(doc, selectionOptions, false);
        clearBoxActionsActive(doc);
        actions.classList.add("mineru-copy-select-panel-open");
        syncSelectPanelActiveState(doc);
        selectionOptions.onSelectPanelActiveChange?.(true);
        setBoxActionsActive(actions, true);
        updateBoxActionPlacement(doc, actions);
      },
    }),
  );
  const selectionActions = doc.createElement("div");
  selectionActions.className = "mineru-copy-selection-actions";
  selectionActions.append(
    createToolbarDivider(doc),
    createSelectionCommandButton(
      doc,
      "copy-selected",
      readerOverlayString(
        "reader-copy-selected-boxes",
        "Copy selected content",
      ),
      getReaderToolbarCopySelectionSVG(),
      () => selectionOptions.onCopySelected?.(),
    ),
    createToolbarDivider(doc),
    createSelectionCommandButton(
      doc,
      "clear-selection",
      readerOverlayString("reader-clear-selection", "Clear selection"),
      getReaderToolbarClearSelectionSVG(),
      () => selectionOptions.onClearSelection?.(),
    ),
  );
  toolbar.append(selectionActions);

  const panel = createSelectCopyPanel(doc, box);
  actions.append(toolbar, panel);
  actions.addEventListener("mouseenter", () => {
    if (
      (selectionOptions.isSelectPanelActive?.() ?? hasOpenSelectPanel(doc)) &&
      !isSelectPanelOpen(actions)
    ) {
      return;
    }
    setBoxActionsActive(actions, true);
    updateBoxActionPlacement(doc, actions);
  });
  actions.addEventListener("mouseleave", () => {
    if (!isSelectPanelOpen(actions)) {
      setBoxActionsActive(actions, false);
    }
  });
  ensureSelectPanelCloseHandlers(doc, selectionOptions);
  return actions;
}

/** 把复制下拉菜单纳入 overlay active 状态，避免浮层下方 box 被 hover。 */
function bindCopyMenuActiveState(
  copyControl: HTMLButtonElement | HTMLDivElement,
  doc: Document,
  actions: HTMLDivElement,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): void {
  if (!hasCopyMenu(box)) {
    return;
  }

  copyControl.addEventListener("mouseenter", () => {
    setFormulaMenuActive(doc, actions, selectionOptions, true);
    updateBoxActionPlacement(doc, actions);
  });
  copyControl.addEventListener("mouseleave", () => {
    setFormulaMenuActive(doc, actions, selectionOptions, false);
  });
}

interface ToolbarButtonOptions {
  action?: string;
  className: string;
  label: string;
  onClick: () => void;
  showText?: boolean;
}

/** 创建与 reader 菜单共用图标和文案的多选操作按钮。 */
function createSelectionCommandButton(
  doc: Document,
  action: string,
  label: string,
  svg: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = createToolbarButton(doc, {
    action,
    className: `mineru-copy-toolbar-button-${action}`,
    label,
    onClick,
  });
  if (svg) {
    const icon = doc.createElement("span");
    icon.className = "mineru-copy-selection-icon";
    icon.style.maskImage = `url("${createReaderToolbarIconDataURI(svg)}")`;
    button.append(icon);
  } else {
    button.textContent = label;
  }
  return button;
}

/** 创建普通文本或公式复制入口。 */
function createToolbarCopyControl(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): HTMLButtonElement | HTMLDivElement {
  if (!isFormulaBox(box)) {
    if (isTableBox(box)) {
      return createTableCopyControl(doc, box, selectionOptions);
    }

    return createToolbarButton(doc, {
      action: "copy",
      className: "mineru-copy-toolbar-button-copy",
      label: readerOverlayString("reader-copy-box", "Copy"),
      onClick: () => {
        if (isImageCopyBox(box)) {
          void copyBoxImageFromStorage(box, selectionOptions.attachment).then(
            (copied) => {
              if (!copied) {
                showReaderOverlayNotice("reader-copy-image-missing");
              }
            },
          );
          return;
        }
        copyText(formatBoxesForCopy([box]));
      },
    });
  }

  const mode = getPref("formulaCopyMode");
  if (mode === "with-dollar" || mode === "without-dollar")
    return createToolbarButton(doc, {
      action: "copy",
      className: "mineru-copy-toolbar-button-copy",
      label: readerOverlayString("reader-copy-box", "Copy"),
      onClick: () => copyText(formatFormulaBoxForCopy(box, mode)),
    });
  const group = doc.createElement("div");
  group.className = "mineru-copy-formula-copy-group mineru-copy-menu-group";
  const label = readerOverlayString(
    "reader-copy-formula-menu",
    "Formula copy options",
  );
  group.title = label;

  const trigger = createToolbarButton(doc, {
    action: "copy",
    className: "mineru-copy-toolbar-button-copy",
    label,
    onClick: () => {},
  });
  const menu = doc.createElement("div");
  menu.className = "mineru-copy-formula-menu mineru-copy-menu";
  menu.title = label;
  menu.append(
    createCopyMenuItem(
      doc,
      readerOverlayString("reader-copy-formula-with-dollar", "Copy with $"),
      () => {
        copyText(formatFormulaBoxForCopy(box, "with-dollar"));
      },
    ),
    createCopyMenuItem(
      doc,
      readerOverlayString(
        "reader-copy-formula-without-dollar",
        "Copy without $",
      ),
      () => {
        copyText(formatFormulaBoxForCopy(box, "without-dollar"));
      },
    ),
  );
  group.append(trigger, menu);
  return group;
}

function createTableCopyControl(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): HTMLDivElement {
  const group = doc.createElement("div");
  group.className = "mineru-copy-table-copy-group mineru-copy-menu-group";
  const label = readerOverlayString(
    "reader-copy-table-menu",
    "Table copy options",
  );
  group.title = label;

  const trigger = createToolbarButton(doc, {
    action: "copy",
    className: "mineru-copy-toolbar-button-copy",
    label,
    onClick: () => {},
  });
  const menu = doc.createElement("div");
  menu.className = "mineru-copy-table-menu mineru-copy-menu";
  menu.title = label;
  menu.append(...createTableCopyMenuItems(doc, box, selectionOptions));
  group.append(trigger, menu);
  return group;
}

function createTableCopyMenuItems(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): HTMLButtonElement[] {
  const formats: Array<{ format: TableCopyFormat; label: string }> = [
    {
      format: "latex",
      label: readerOverlayString("reader-copy-table-latex", "LaTeX"),
    },
    {
      format: "markdown",
      label: readerOverlayString("reader-copy-table-markdown", "Markdown"),
    },
    {
      format: "html",
      label: readerOverlayString("reader-copy-table-html", "HTML"),
    },
    {
      format: "tsv",
      label: readerOverlayString("reader-copy-table-tsv", "TSV"),
    },
    {
      format: "image",
      label: readerOverlayString("reader-copy-table-image", "Image"),
    },
  ];
  return formats.map(({ format, label }) =>
    createTableCopyMenuItem(doc, label, () => {
      copyTableBoxByFormat(box, format, selectionOptions);
    }),
  );
}

function copyTableBoxByFormat(
  box: NormalizedBox,
  format: TableCopyFormat,
  selectionOptions: ReaderOverlaySelectionOptions,
): void {
  if (format === "image") {
    void copyBoxImageFromStorage(box, selectionOptions.attachment).then(
      (copied) => {
        if (!copied) {
          showReaderOverlayNotice("reader-copy-image-missing");
        }
      },
    );
    return;
  }

  copyText(formatTableBoxForCopy(box, format as TableCopyTextFormat));
}

/** 创建 toolbar 按钮并阻止事件继续进入 PDF.js 选择逻辑。 */
function createToolbarButton(
  doc: Document,
  options: ToolbarButtonOptions,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = `mineru-copy-toolbar-button ${options.className}`;
  button.title = options.label;
  button.textContent = options.showText ? options.label : "";
  button.setAttribute("aria-label", options.label);
  if (options.action) {
    button.dataset.mineruAction = options.action;
  }
  button.addEventListener("click", (event) => {
    stopOverlayActionEvent(event);
    options.onClick();
  });
  return button;
}

/** 创建 toolbar 分隔线。 */
function createToolbarDivider(doc: Document): HTMLSpanElement {
  const divider = doc.createElement("span");
  divider.className = "mineru-copy-toolbar-divider";
  divider.setAttribute("aria-hidden", "true");
  return divider;
}

/** 创建复制下拉菜单中的具体复制动作。 */
function createCopyMenuItem(
  doc: Document,
  label: string,
  onCopy: () => void,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "mineru-copy-formula-menu-item mineru-copy-menu-item";
  button.textContent = label;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", (event) => {
    stopOverlayActionEvent(event);
    onCopy();
  });
  return button;
}

function createTableCopyMenuItem(
  doc: Document,
  label: string,
  onCopy: () => void,
): HTMLButtonElement {
  const button = createCopyMenuItem(doc, label, onCopy);
  button.className = `${button.className} mineru-copy-table-menu-item`;
  return button;
}

/** 创建可选中文本的 readonly 面板。 */
function createSelectCopyPanel(
  doc: Document,
  box: NormalizedBox,
): HTMLDivElement {
  const panel = doc.createElement("div");
  panel.className = "mineru-copy-select-panel";

  const textarea = doc.createElement("textarea");
  textarea.className = "mineru-copy-select-panel-textarea";
  textarea.value = getSelectableBoxText(box);
  textarea.readOnly = true;
  textarea.rows = computeSelectPanelRows(textarea.value);
  textarea.setAttribute(
    "aria-label",
    readerOverlayString("reader-select-copy-box", "Select copy"),
  );
  for (const eventName of [
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "click",
    "dblclick",
    "contextmenu",
  ]) {
    panel.addEventListener(eventName, stopSelectPanelPointerEvent);
    textarea.addEventListener(eventName, stopSelectPanelPointerEvent);
  }
  textarea.addEventListener("keydown", stopSelectPanelKeydownEvent);
  panel.append(textarea);
  return panel;
}

/** 获取 select-copy 面板中允许用户手动选择的文本。 */
export function getSelectableBoxText(box: NormalizedBox): string {
  if (isFormulaBox(box)) {
    return formatFormulaBoxForCopy(
      box,
      getPref("formulaCopyMode") === "without-dollar"
        ? "without-dollar"
        : "with-dollar",
    );
  }

  if (isTableBox(box)) {
    return formatTableBoxForCopy(box, "markdown");
  }

  return box.markdown || formatBoxesForCopy([box]);
}

/** 根据文本长度估算 textarea 初始行数，避免长内容面板仍只有默认两行。 */
export function computeSelectPanelRows(value: string): number {
  const minRows = 4;
  const maxRows = 12;
  const approximateColumns = 48;
  const rows = value.split(/\r?\n/).reduce((count, line) => {
    return count + Math.max(1, Math.ceil(line.length / approximateColumns));
  }, 0);
  return Math.max(minRows, Math.min(maxRows, rows));
}

/** 阻止 overlay action 的事件继续触发 PDF.js 或 box 选择。 */
export function stopOverlayActionEvent(event: Event): void {
  event.preventDefault();
  event.stopPropagation();
}

/** 隔离 textarea 键盘事件，Ctrl/Cmd+C 直接复制选区，避免 reader 全局 copy handler 接管。 */
function stopSelectPanelKeydownEvent(this: EventTarget, event: Event): void {
  const textarea = findSelectPanelTextareaTarget(event.target ?? this);
  if (textarea && isSelectPanelCopyShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    copyText(getSelectedTextareaText(textarea));
    return;
  }

  event.stopPropagation();
}

/** 只隔离面板指针事件冒泡，保留 textarea 的原生选择、滚动条与 resize 行为。 */
function stopSelectPanelPointerEvent(this: EventTarget, event: Event): void {
  focusSelectPanelTextareaForPointerStart(event, this);
  event.stopPropagation();
  event.stopImmediatePropagation?.();
}

function isSelectPanelCopyShortcut(event: Event): boolean {
  const keyboardEvent = event as KeyboardEvent;
  return (
    event.type === "keydown" &&
    keyboardEvent.key?.toLowerCase() === "c" &&
    (keyboardEvent.ctrlKey || keyboardEvent.metaKey)
  );
}

function getSelectedTextareaText(textarea: HTMLTextAreaElement): string {
  const selectionStart = textarea.selectionStart;
  const selectionEnd = textarea.selectionEnd;
  if (selectionStart === null || selectionEnd === null) {
    return "";
  }

  const start = Math.min(selectionStart, selectionEnd);
  const end = Math.max(selectionStart, selectionEnd);
  return textarea.value.slice(start, end);
}

function focusSelectPanelTextareaForPointerStart(
  event: Event,
  currentTarget: EventTarget | null,
): void {
  if (event.type !== "pointerdown" && event.type !== "mousedown") {
    return;
  }

  const textarea = findSelectPanelTextareaTarget(event.target ?? currentTarget);
  if (!textarea) {
    return;
  }

  try {
    textarea.focus({ preventScroll: true });
  } catch {
    try {
      textarea.focus();
    } catch {
      // 焦点诊断不能影响 textarea 原生指针行为。
    }
  }
}

function findSelectPanelTextareaTarget(
  target: EventTarget | null,
): HTMLTextAreaElement | null {
  const element = target as HTMLElement | null;
  if (!element) {
    return null;
  }

  const closest = element.closest?.bind(element);
  if (closest) {
    try {
      return closest(
        ".mineru-copy-select-panel-textarea",
      ) as HTMLTextAreaElement | null;
    } catch {
      // Reader teardown can leave cross-window dead objects behind.
    }
  }

  let current: HTMLElement | null = element;
  while (current) {
    if (hasClassName(current, "mineru-copy-select-panel-textarea")) {
      return current as HTMLTextAreaElement;
    }
    current = current.parentElement as HTMLElement | null;
  }
  return null;
}

function closeOpenSelectPanels(
  doc: Document,
  selectionOptions: ReaderOverlaySelectionOptions = {},
  notifyActiveChange = true,
): void {
  safeReaderOverlayCleanup(() => {
    for (const actions of doc.querySelectorAll(
      ".mineru-copy-select-panel-open",
    )) {
      actions.classList.remove("mineru-copy-select-panel-open");
      setBoxActionsActive(actions as HTMLDivElement, false);
    }
    syncSelectPanelActiveState(doc);
    if (notifyActiveChange) {
      selectionOptions.onSelectPanelActiveChange?.(false);
    }
  });
}

function updateBoxActionPlacement(
  doc: Document,
  actions: HTMLDivElement,
): void {
  clearHorizontalPlacement(actions);
  const rect = actions.getBoundingClientRect();
  const viewportHeight = getViewportHeight(doc);
  const viewportWidth = getViewportWidth(doc);
  const toolbarAbove = viewportHeight > 0 && rect.bottom > viewportHeight;
  const panelBelow = rect.top < SELECT_PANEL_TOP_GUARD_PX;
  const shiftRight = viewportWidth > 0 && rect.left < VIEWPORT_EDGE_GUARD_PX;
  const shiftLeft =
    !shiftRight &&
    viewportWidth > 0 &&
    rect.right > viewportWidth - VIEWPORT_EDGE_GUARD_PX;

  actions.classList.toggle("mineru-copy-toolbar-above", toolbarAbove);
  actions.classList.toggle("mineru-copy-toolbar-below", !toolbarAbove);
  actions.classList.toggle("mineru-copy-select-panel-below", panelBelow);
  actions.classList.toggle("mineru-copy-select-panel-above", !panelBelow);
  actions.classList.toggle("mineru-copy-toolbar-shift-right", shiftRight);
  actions.classList.toggle("mineru-copy-toolbar-shift-left", shiftLeft);
  actions.classList.toggle("mineru-copy-select-panel-right", shiftRight);
  actions.classList.toggle("mineru-copy-select-panel-left", shiftLeft);
}

function clearHorizontalPlacement(actions: HTMLDivElement): void {
  actions.classList.remove(...HORIZONTAL_PLACEMENT_CLASSES);
}

function getViewportHeight(doc: Document): number {
  return (
    doc.defaultView?.innerHeight ??
    doc.documentElement?.clientHeight ??
    doc.body?.clientHeight ??
    0
  );
}

function getViewportWidth(doc: Document): number {
  return (
    doc.defaultView?.innerWidth ??
    doc.documentElement?.clientWidth ??
    doc.body?.clientWidth ??
    0
  );
}

function isInsideActions(target: EventTarget | null): boolean {
  const closest = (target as { closest?: (selector: string) => Element | null })
    ?.closest;
  if (typeof closest === "function") {
    try {
      if (closest.call(target, ".mineru-copy-box-actions")) {
        return true;
      }
    } catch {
      // Cross-window dead objects can throw during reader teardown.
    }
  }

  let element = target as {
    className?: unknown;
    classList?: { contains: (className: string) => boolean };
    parentElement?: unknown;
  } | null;
  while (element) {
    if (hasClassName(element, "mineru-copy-box-actions")) {
      return true;
    }
    element = element.parentElement as typeof element;
  }
  return false;
}

function hasClassName(
  element: {
    className?: unknown;
    classList?: { contains: (className: string) => boolean };
  },
  className: string,
): boolean {
  if (element.classList?.contains(className)) {
    return true;
  }
  return (
    typeof element.className === "string" &&
    element.className.split(/\s+/).includes(className)
  );
}

function setBoxActionsActive(actions: HTMLDivElement, active: boolean): void {
  actions.parentElement?.classList.toggle(ACTIVE_BOX_ACTIONS_CLASS, active);
  syncPageLayerActionsActiveState(actions);
}

function isSelectPanelOpen(actions: HTMLElement): boolean {
  return hasClassName(actions, "mineru-copy-select-panel-open");
}

function hasOpenSelectPanel(doc: Document): boolean {
  return doc.querySelectorAll(".mineru-copy-select-panel-open").length > 0;
}

function hasOpenFormulaMenu(doc: Document): boolean {
  return doc.querySelectorAll(".mineru-copy-formula-menu-open").length > 0;
}

function clearBoxActionsActive(doc: Document): void {
  for (const actions of doc.querySelectorAll(".mineru-copy-box-actions")) {
    setBoxActionsActive(actions as HTMLDivElement, false);
  }
}

function syncSelectPanelActiveState(doc: Document): void {
  const active = hasOpenSelectPanel(doc);
  for (const root of doc.querySelectorAll(".mineru-copy-overlay-root")) {
    root.classList.toggle("mineru-copy-select-panel-active", active);
  }
}

function setFormulaMenuActive(
  doc: Document,
  actions: HTMLDivElement,
  selectionOptions: ReaderOverlaySelectionOptions,
  active: boolean,
): void {
  actions.classList.toggle("mineru-copy-formula-menu-open", active);
  syncFormulaMenuActiveState(doc);
  selectionOptions.onFormulaMenuActiveChange?.(hasOpenFormulaMenu(doc));
  if (active) {
    setBoxActionsActive(actions, true);
  } else if (!isSelectPanelOpen(actions)) {
    setBoxActionsActive(actions, false);
  }
}

function syncFormulaMenuActiveState(doc: Document): void {
  const active = hasOpenFormulaMenu(doc);
  for (const root of doc.querySelectorAll(".mineru-copy-overlay-root")) {
    root.classList.toggle("mineru-copy-formula-menu-active", active);
  }
}

function syncPageLayerActionsActiveState(actions: HTMLElement): void {
  const pageLayer = findAncestorWithClass(actions, "mineru-copy-page-layer");
  if (!pageLayer) {
    return;
  }

  pageLayer.classList.toggle(
    "mineru-copy-page-layer-actions-active",
    pageLayer.querySelectorAll(".mineru-copy-box-actions-active").length > 0,
  );
}

function findAncestorWithClass(
  element: HTMLElement,
  className: string,
): HTMLElement | null {
  let current: HTMLElement | null = element;
  while (current) {
    if (hasClassName(current, className)) {
      return current;
    }
    current = current.parentElement as HTMLElement | null;
  }
  return null;
}

function ensureSelectPanelCloseHandlers(
  doc: Document,
  selectionOptions: ReaderOverlaySelectionOptions,
): void {
  selectPanelOptionsByDoc.set(doc, selectionOptions);
  if (selectPanelCloseHandlerDocs.has(doc)) {
    return;
  }
  selectPanelCloseHandlerDocs.add(doc);

  doc.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key === "Escape") {
      closeOpenSelectPanels(doc, selectPanelOptionsByDoc.get(doc));
    }
  });
  doc.addEventListener(
    "mousedown",
    (event) => {
      if (!isInsideActions(event.target)) {
        closeOpenSelectPanels(doc, selectPanelOptionsByDoc.get(doc));
      }
    },
    true,
  );
}

/** 创建一个不会把点击继续冒泡到 PDF.js 的复制按钮。 */
export function createCopyButton(
  doc: Document,
  label: string,
  onCopy: () => void,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "mineru-copy-button";
  button.textContent = label;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onCopy();
  });
  return button;
}

/** 判断当前 box 是否属于公式类。 */
export function isFormulaBox(box: NormalizedBox): boolean {
  return [
    "formula",
    "interline_equation",
    "equation_interline",
    "inline_equation",
    "equation_inline",
    "equation",
  ].includes(box.type);
}

function isTableBox(box: NormalizedBox): boolean {
  return ["table", "table_body"].includes(normalizeBoxType(box.type));
}

function hasCopyMenu(box: NormalizedBox): boolean {
  return (
    isTableBox(box) ||
    (isFormulaBox(box) &&
      !["with-dollar", "without-dollar"].includes(getPref("formulaCopyMode")))
  );
}

/** 过滤出当前页真正需要渲染的 box 集合。 */
export function getRenderablePageBoxes(
  boxes: NormalizedBox[],
): NormalizedBox[] {
  return boxes.filter((box) => !isStructuralReferenceContainerBox(box, boxes));
}

/** 判断 list 容器是否只是 reference boxes 的结构包裹层。 */
export function isStructuralReferenceContainerBox(
  box: NormalizedBox,
  boxes: NormalizedBox[],
): boolean {
  return (
    normalizeBoxType(box.type) === "list" &&
    boxes.some(
      (candidate) =>
        candidate !== box &&
        isReferenceBoxType(candidate.type) &&
        containsBox(box, candidate),
    )
  );
}

/** 判断 child 是否完全位于 container 内部。 */
export function containsBox(
  container: NormalizedBox,
  child: NormalizedBox,
): boolean {
  if (container.page !== child.page) {
    return false;
  }

  const epsilon = 0.0001;
  const containerRight = container.bbox.x + container.bbox.width;
  const containerBottom = container.bbox.y + container.bbox.height;
  const childRight = child.bbox.x + child.bbox.width;
  const childBottom = child.bbox.y + child.bbox.height;

  return (
    child.bbox.x + epsilon >= container.bbox.x &&
    child.bbox.y + epsilon >= container.bbox.y &&
    childRight <= containerRight + epsilon &&
    childBottom <= containerBottom + epsilon
  );
}

/** 把内部 box type 归一成 reader UI 展示标签。 */
export function formatBoxTypeLabel(type: string): string {
  const normalized = normalizeBoxType(type);
  const labels: Record<string, { id: string; fallback: string }> = {
    text: { id: "reader-box-type-text", fallback: "Text" },
    paragraph: { id: "reader-box-type-text", fallback: "Text" },
    title: { id: "reader-box-type-title", fallback: "Title" },
    list: { id: "reader-box-type-list", fallback: "List" },
    table: { id: "reader-box-type-table", fallback: "Table" },
    table_body: { id: "reader-box-type-table", fallback: "Table" },
    chart: { id: "reader-box-type-chart", fallback: "Chart" },
    chart_body: { id: "reader-box-type-chart", fallback: "Chart" },
    figure: { id: "reader-box-type-image", fallback: "Image" },
    image: { id: "reader-box-type-image", fallback: "Image" },
    image_body: { id: "reader-box-type-image", fallback: "Image" },
    image_caption: {
      id: "reader-box-type-image-caption",
      fallback: "Image caption",
    },
    table_caption: {
      id: "reader-box-type-table-caption",
      fallback: "Table caption",
    },
    chart_caption: {
      id: "reader-box-type-chart-caption",
      fallback: "Chart caption",
    },
    image_footnote: {
      id: "reader-box-type-image-footnote",
      fallback: "Image footnote",
    },
    table_footnote: {
      id: "reader-box-type-table-footnote",
      fallback: "Table footnote",
    },
    chart_footnote: {
      id: "reader-box-type-chart-footnote",
      fallback: "Chart footnote",
    },
    page_header: { id: "reader-box-type-page-header", fallback: "Header" },
    header: { id: "reader-box-type-page-header", fallback: "Header" },
    page_footer: { id: "reader-box-type-page-footer", fallback: "Footer" },
    footer: { id: "reader-box-type-page-footer", fallback: "Footer" },
    page_footnote: { id: "reader-box-type-footnote", fallback: "Footnote" },
    footnote: { id: "reader-box-type-footnote", fallback: "Footnote" },
    page_number: { id: "reader-box-type-page-number", fallback: "Page number" },
    ref_text: { id: "reader-box-type-reference", fallback: "Reference" },
    reference: { id: "reader-box-type-reference", fallback: "Reference" },
    citation: { id: "reader-box-type-reference", fallback: "Reference" },
    bibliography: { id: "reader-box-type-reference", fallback: "Reference" },
    formula: { id: "reader-box-type-formula", fallback: "Formula" },
    interline_equation: { id: "reader-box-type-formula", fallback: "Formula" },
    equation_interline: { id: "reader-box-type-formula", fallback: "Formula" },
    inline_equation: { id: "reader-box-type-formula", fallback: "Formula" },
    equation_inline: { id: "reader-box-type-formula", fallback: "Formula" },
    equation: { id: "reader-box-type-formula", fallback: "Formula" },
    index: { id: "reader-box-type-index", fallback: "Index" },
    phonetic: { id: "reader-box-type-phonetic", fallback: "Phonetic" },
    code: { id: "reader-box-type-code", fallback: "Code" },
    algorithm: { id: "reader-box-type-algorithm", fallback: "Algorithm" },
    code_caption: {
      id: "reader-box-type-code-caption",
      fallback: "Code caption",
    },
    code_body: {
      id: "reader-box-type-code-body",
      fallback: "Algorithm description",
    },
    code_footnote: {
      id: "reader-box-type-code-footnote",
      fallback: "Code footnote",
    },
    aside_text: { id: "reader-box-type-aside", fallback: "Aside" },
    page_aside_text: { id: "reader-box-type-aside", fallback: "Aside" },
    unknown: { id: "reader-box-type-unknown", fallback: "Unknown" },
  };
  const label = labels[normalized];
  return label
    ? readerOverlayString(label.id as never, label.fallback)
    : normalized;
}

/** 判断当前 type 是否属于 reference 类 box。 */
export function isReferenceBoxType(type: string): boolean {
  return ["ref_text", "reference", "citation", "bibliography"].includes(
    normalizeBoxType(type),
  );
}

/** 统一 box type 的大小写与空白，便于后续判断。 */
export function normalizeBoxType(type: string): string {
  return type.trim().toLowerCase();
}

/** 按页对 boxes 分组，并保持页码升序。 */
export function groupBoxesByPage(
  boxes: NormalizedBox[],
): Array<{ page: number; boxes: NormalizedBox[] }> {
  const pages = new Map<number, NormalizedBox[]>();
  for (const box of boxes) {
    const page = Number.isFinite(box.page) ? box.page : 1;
    const pageBoxes = pages.get(page);
    if (pageBoxes) {
      pageBoxes.push(box);
    } else {
      pages.set(page, [box]);
    }
  }
  return [...pages]
    .sort(([a], [b]) => a - b)
    .map(([page, pageBoxes]) => ({ page, boxes: pageBoxes }));
}

/** 把 0-1 范围的数值格式化成最多四位小数的百分比字符串。 */
export function formatPercent(value: number): string {
  const percent = clamp01(value) * 100;
  return `${Number(percent.toFixed(4))}%`;
}

/** 把非法或越界数值钳制到 0-1 区间。 */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}
