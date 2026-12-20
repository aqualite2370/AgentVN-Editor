import { ArrowRight, BookOpen, Ellipsis, FileInput, FolderOpen, History, MessageCircle, Plus, Search, Trash2, X } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { ProjectSummary } from "../../api/types";
import type { EditorProjectFile } from "../../types/nodes";
import { projectCovers } from "./projectCover";
import "./ProjectHome.css";

export interface RecentProjectRecord extends ProjectSummary {
  project?: EditorProjectFile;
}

const QQ_GROUP_QR_IMAGE = "/agentvn-qq-qrcode.jpg";
const QR_DIALOG_EXIT_MS = 220;
const HOME_DISPLAY_VERSION = "2.2.0";

function formatProjectTime(value: string, dateOnly = false): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return dateOnly ? date.toLocaleDateString() : date.toLocaleString();
}

function formatProjectSize(sizeBytes: number | undefined, source?: RecentProjectRecord["size_source"]): string {
  if (source === "unknown" || !Number.isFinite(sizeBytes) || (sizeBytes ?? 0) <= 0) return "未保存";
  const bytes = sizeBytes ?? 0;
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = -1;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const precision = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(precision)} ${units[unitIndex]}`;
}

function projectNodeStatus(record: RecentProjectRecord): string {
  const count = record.project?.nodes.length ?? record.node_count;
  return count === 0 ? "新项目" : `${count} 个节点`;
}

function projectStatus(record: RecentProjectRecord): string {
  return `${projectNodeStatus(record)} · ${formatProjectSize(record.size_bytes, record.size_source)}`;
}

const ProjectCover = memo(function ProjectCover({ record }: { record: RecentProjectRecord }) {
  const sources = useMemo(() => projectCovers(record, record.project), [record]);
  const [failed, setFailed] = useState(0);
  const [visible, setVisible] = useState(false);
  const frame = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    setFailed(0);
    if (!sources.length || !frame.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    });
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [sources]);

  let seed = 0;
  for (const char of record.project_id) seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
  const src = visible && sources[failed];
  return (
    <span ref={frame} className="shelf-cover" data-palette={seed % 5} aria-hidden="true">
      <svg viewBox="0 0 320 180" fill="currentColor" style={{ transform: seed & 8 ? "scaleX(-1)" : undefined }}>
        <circle cx={76 + seed % 78} cy={57 + seed % 17} r={25 + seed % 15} fill="#fff5db" opacity=".86" />
        <path d="M0 108Q50 85 96 102T213 90T320 66V180H0Z" opacity=".21" />
        <path d="M0 76Q55 84 109 120T235 118T320 92V180H0Z" opacity=".36" />
        <path d="M0 158Q49 125 119 141T241 130T320 108V180H0Z" opacity=".52" />
        <path d="M0 119Q42 127 89 155T205 163T320 148V180H0Z" opacity=".7" />
      </svg>
      {src && <img key={failed} src={src} loading="lazy" decoding="async" alt="" referrerPolicy="no-referrer"
        onLoad={(event) => { event.currentTarget.classList.add("is-ready"); }}
        onError={() => setFailed(failed + 1)} />}
    </span>
  );
});

export function ProjectHome({
  recentProjects,
  currentDraft,
  onCreateProject,
  onOpenDraft,
  onOpenProject,
  onDeleteProject,
  onImportProject,
  onSelectProjectFile,
  statusMessage,
  busyMessage,
  isHydrating = false,
  updateAction,
  updateStatus,
}: {
  recentProjects: RecentProjectRecord[];
  currentDraft?: EditorProjectFile;
  onCreateProject: () => void;
  onOpenDraft: () => void;
  onOpenProject: (record: RecentProjectRecord) => void;
  onDeleteProject: (record: RecentProjectRecord) => void;
  onImportProject: (file: File) => void;
  onSelectProjectFile?: () => void;
  statusMessage?: string;
  busyMessage?: string;
  isHydrating?: boolean;
  updateAction?: ReactNode;
  updateStatus?: string;
}) {
  const hasDraft = Boolean(currentDraft);
  // Resume loads the saved project by ID. Its catalog name is authoritative;
  // keep the local fallback draft itself untouched, including unsaved content.
  const draftTitle = recentProjects.find((record) => record.project_id === currentDraft?.project_id)?.title
    ?? currentDraft?.title;
  const draftTime = currentDraft ? formatProjectTime(currentDraft.updated_at) : undefined;
  const [query, setQuery] = useState("");
  const [menuId, setMenuId] = useState<string>();
  const search = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const normalizedQuery = query.trim().toLowerCase();
  const cards = useMemo(() => recentProjects.map((record) => ({
    record,
    status: projectStatus(record),
    date: formatProjectTime(record.updated_at, true),
  })), [recentProjects]);
  const projects = useMemo(() => cards.filter(({ record }) =>
    !normalizedQuery || (record.title || "未命名视觉小说").toLowerCase().includes(normalizedQuery)
    || record.author?.toLowerCase().includes(normalizedQuery)
  ), [cards, normalizedQuery]);
  const [pendingDelete, setPendingDelete] = useState<RecentProjectRecord>();
  const [isQrDialogOpen, setIsQrDialogOpen] = useState(false);
  const [isQrDialogClosing, setIsQrDialogClosing] = useState(false);
  const qrDialogCloseTimerRef = useRef<number | null>(null);
  const modalRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modalTrigger = useRef<HTMLButtonElement>(null);
  const modalOpen = isQrDialogOpen || Boolean(pendingDelete);
  const actionsDisabled = isHydrating || Boolean(busyMessage);
  const empty = !isHydrating && !hasDraft && recentProjects.length === 0;

  useLayoutEffect(() => {
    if (!menuId) return;
    if (actionsDisabled || !menu.current) {
      setMenuId(undefined);
      return;
    }
    menu.current.querySelector("button")?.focus({ preventScroll: true });
    function dismiss(event: Event) {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !menuTrigger.current?.contains(event.target)) {
        setMenuId(undefined);
      }
    }
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss);
    };
  }, [menuId, actionsDisabled, projects]);

  function clearQrDialogCloseTimer() {
    if (qrDialogCloseTimerRef.current === null) return;
    window.clearTimeout(qrDialogCloseTimerRef.current);
    qrDialogCloseTimerRef.current = null;
  }

  function openQrDialog() {
    clearQrDialogCloseTimer();
    setIsQrDialogClosing(false);
    setIsQrDialogOpen(true);
  }

  function closeQrDialog() {
    if (!isQrDialogOpen || isQrDialogClosing) return;
    setIsQrDialogClosing(true);
    clearQrDialogCloseTimer();
    const exitMs = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 1 : QR_DIALOG_EXIT_MS;
    qrDialogCloseTimerRef.current = window.setTimeout(() => {
      setIsQrDialogOpen(false);
      setIsQrDialogClosing(false);
      qrDialogCloseTimerRef.current = null;
    }, exitMs);
  }

  useEffect(() => {
    return () => clearQrDialogCloseTimer();
  }, []);

  useLayoutEffect(() => {
    if (!modalOpen) return;
    const trigger = modalTrigger.current;
    modalRef.current?.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
    return () => {
      // React has to remove inert before the trigger can receive focus again.
      queueMicrotask(() => {
        if (modalRef.current || !headingRef.current?.isConnected) return;
        (trigger?.isConnected ? trigger : headingRef.current).focus();
      });
    };
  }, [modalOpen]);

  function handleModalKeyDown(event: KeyboardEvent<HTMLElement>, close: () => void) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    if (event.key !== "Tab") return;
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    const next = event.shiftKey && document.activeElement === first ? last
      : !event.shiftKey && document.activeElement === last ? first
      : undefined;
    if (next) {
      event.preventDefault();
      next.focus();
    }
  }

  function confirmDeleteProject() {
    if (!pendingDelete) return;
    onDeleteProject(pendingDelete);
    setPendingDelete(undefined);
  }

  function renderImportAction(className: string, iconSize: number) {
    return (
      <button
        type="button"
        className={className}
        data-help-key="home.importProject"
        disabled={isHydrating}
        aria-disabled={actionsDisabled}
        onClick={() => {
          if (actionsDisabled) return;
          if (onSelectProjectFile) onSelectProjectFile();
          else fileInputRef.current?.click();
        }}
      >
        <FileInput size={iconSize} />
        <span>导入项目</span>
      </button>
    );
  }

  return (
    <main className={`project-home project-shelf${empty ? " is-empty" : ""}`}>
      <header className="project-home-header" inert={modalOpen}>
        <div className="shelf-brand"><BookOpen size={22} aria-hidden="true" />AgentVN</div>
        <div className={`project-home-update-row${updateAction ? " has-update-action" : ""}`}>
          {updateAction && <p className="home-update-status" role="status">{updateStatus}</p>}
          {updateAction}
          {import.meta.env.VITE_COMMUNITY_QR === "1" && <button
            type="button"
            className="home-action home-action-qq"
            data-help-key="home.qqGroup"
            aria-label={`查看 QQ 群聊 二维码，当前版本 ${HOME_DISPLAY_VERSION}`}
            aria-haspopup="dialog"
            aria-expanded={isQrDialogOpen && !isQrDialogClosing}
            onClick={(event) => {
              modalTrigger.current = event.currentTarget;
              openQrDialog();
            }}
          >
            <MessageCircle size={17} /><span>交流群</span>
          </button>}
        </div>
      </header>

      <section className="project-home-layout" aria-label="项目入口" inert={modalOpen}>
        {!onSelectProjectFile && (
          <input
            ref={fileInputRef}
            type="file"
            accept=".vnproj,.json"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file && !actionsDisabled) onImportProject(file);
            }}
          />
        )}
        <section className="project-command-panel" aria-label="创建或打开项目">
          <div className="shelf-heading">
            <h1 ref={headingRef} tabIndex={-1}>{empty ? "创建你的第一个项目" : "我的项目"}</h1>
            <div className="shelf-actions">
              {renderImportAction("home-action home-action-file project-import-button", 18)}
              <button type="button" className={`home-action ${hasDraft ? "home-action-secondary" : "home-action-primary"}`}
                data-help-key="home.createProject" onClick={() => !actionsDisabled && onCreateProject()}
                disabled={isHydrating} aria-disabled={actionsDisabled}>
                <Plus size={18} /><span>新建项目</span>
              </button>
            </div>
          </div>
          {isHydrating && !busyMessage && <p role="status">正在恢复项目…</p>}
          {busyMessage && <p className="project-import-status is-working" role="status">{busyMessage}</p>}
          {statusMessage && <p className="project-import-status" role="alert">{statusMessage}</p>}
          {currentDraft && !isHydrating && (
            <div className="shelf-resume">
              <History size={22} aria-hidden="true" />
              <div className="command-panel-copy">
                <p>{draftTitle || "未命名视觉小说"}</p>
                <small>上次自动保存于 {draftTime}</small>
              </div>
              <button type="button" className="home-action home-action-primary" data-help-key="home.openDraft"
                onClick={() => !actionsDisabled && onOpenDraft()} aria-disabled={actionsDisabled}>
                <span>继续上次编辑</span><ArrowRight size={17} />
              </button>
            </div>
          )}
        </section>

        {recentProjects.length > 0 && (
          <section className="recent-projects-panel" aria-label="最近项目">
            <header>
              <h2>全部项目 <span aria-live="polite">{projects.length}</span></h2>
              <label className="shelf-search">
                <Search size={17} aria-hidden="true" />
                <input ref={search} type="search" value={query} aria-label="搜索项目或作者" placeholder="搜索项目或作者"
                  onChange={(event) => setQuery(event.currentTarget.value)} />
              </label>
            </header>
            {projects.length === 0 ? (
              <div className="project-empty-state">
                <strong>没有匹配的项目</strong>
                <button type="button" onClick={() => { setQuery(""); search.current?.focus(); }}>清除搜索</button>
              </div>
            ) : (
              <div className="recent-project-list">
                {projects.map(({ record, status, date }, index) => {
                  const title = record.title || "未命名视觉小说";
                  const expanded = menuId === record.project_id;
                  return (
                    <article key={record.project_id} className="recent-project-item" data-project-id={record.project_id}
                      style={{ "--item-index": Math.min(index, 7) } as CSSProperties}>
                      <button type="button" className="recent-project-open" data-help-key="home.recentProject"
                        disabled={isHydrating} aria-disabled={actionsDisabled}
                        onClick={() => !actionsDisabled && onOpenProject(record)}>
                        <ProjectCover record={record} />
                        <span className="recent-project-main">
                          <strong>{title}</strong>
                          {record.author && <small>{record.author}</small>}
                        </span>
                        <span className="recent-project-meta">
                          <em>{status}</em>
                          <time>{date}</time>
                        </span>
                      </button>
                      <button type="button" className="shelf-menu-trigger" aria-label={`项目操作 ${title}`}
                        aria-expanded={expanded} aria-haspopup="menu" disabled={actionsDisabled}
                        onClick={(event) => {
                          menuTrigger.current = event.currentTarget;
                          setMenuId(expanded ? undefined : record.project_id);
                        }}>
                        <Ellipsis size={19} />
                      </button>
                      {expanded && (
                        <div ref={menu} className="shelf-menu" role="menu" aria-label={title}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              event.stopPropagation();
                              setMenuId(undefined);
                              menuTrigger.current?.focus({ preventScroll: true });
                            }
                            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                              event.preventDefault();
                              const buttons = event.currentTarget.querySelectorAll("button");
                              buttons[document.activeElement === buttons[0] ? 1 : 0]?.focus();
                            }
                          }}>
                          <button type="button" role="menuitem" disabled={actionsDisabled}
                            onClick={() => {
                              setMenuId(undefined);
                              onOpenProject(record);
                            }}>
                            <FolderOpen size={16} />打开项目
                          </button>
                          <button type="button" role="menuitem" className="recent-project-delete" disabled={actionsDisabled}
                            aria-label={`删除项目 ${title}`} data-help-key="home.deleteRecentProject"
                            onClick={() => {
                              modalTrigger.current = menuTrigger.current;
                              setMenuId(undefined);
                              setPendingDelete(record);
                            }}>
                            <Trash2 size={16} />删除项目
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </section>
      {isQrDialogOpen && (
        <div className={`qq-qrcode-dialog-backdrop${isQrDialogClosing ? " is-closing" : ""}`} role="presentation" onMouseDown={closeQrDialog}>
          <section
            ref={modalRef}
            className="qq-qrcode-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="qq-qrcode-title"
            aria-describedby="qq-qrcode-description"
            onMouseDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => handleModalKeyDown(event, closeQrDialog)}
          >
            <button
              type="button"
              className="qq-qrcode-close"
              data-initial-focus
              data-help-key="home.qqDialogClose"
              aria-label="关闭 QQ 群二维码"
              title="关闭 QQ 群二维码"
              data-tooltip="关闭 QQ 群二维码"
              onClick={closeQrDialog}
            >
              <X size={17} aria-hidden="true" />
            </button>
            <div className="qq-qrcode-copy">
              <h3 id="qq-qrcode-title">AgentVN 视觉小说交流群</h3>
              <p id="qq-qrcode-description">扫描二维码加入群聊，获取版本更新与使用反馈支持。</p>
            </div>
            <div className="qq-qrcode-image-frame">
              <img src={QQ_GROUP_QR_IMAGE} alt="AgentVN QQ 群聊二维码" />
            </div>
          </section>
        </div>
      )}
      {pendingDelete && (
        <div className="project-delete-dialog-backdrop" role="presentation" onMouseDown={() => setPendingDelete(undefined)}>
          <section
            ref={modalRef}
            className="project-delete-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="project-delete-title"
            aria-describedby="project-delete-description"
            onMouseDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => handleModalKeyDown(event, () => setPendingDelete(undefined))}
          >
            <button
              type="button"
              className="project-delete-close"
              data-help-key="home.deleteDialogClose"
              aria-label="关闭删除项目确认"
              title="关闭删除项目确认"
              data-tooltip="关闭删除项目确认"
              onClick={() => setPendingDelete(undefined)}
            >
              <X size={17} aria-hidden="true" />
            </button>
            <div className="project-delete-icon">
              <Trash2 size={22} />
            </div>
            <div>
              <h3 id="project-delete-title">删除这个项目？</h3>
            </div>
            <p id="project-delete-description">
              将从 AgentVN 的项目库中删除
              <strong> {pendingDelete.title || "未命名视觉小说"} </strong>
              和对应的本机草稿。已导出的 .vnproj 文件会保留。
            </p>
            <dl>
              <div>
                <dt>更新时间</dt>
                <dd>{formatProjectTime(pendingDelete.updated_at)}</dd>
              </div>
              <div>
                <dt>项目状态</dt>
                <dd>{projectStatus(pendingDelete)}</dd>
              </div>
            </dl>
            <div className="project-delete-actions">
              <button type="button" className="home-action home-action-ghost" data-initial-focus data-help-key="home.deleteDialogCancel" onClick={() => setPendingDelete(undefined)}>
                取消
              </button>
              <button type="button" className="home-action project-delete-confirm" data-help-key="home.deleteDialogConfirm" onClick={confirmDeleteProject}>
                删除项目
              </button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
