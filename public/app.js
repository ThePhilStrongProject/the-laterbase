import { html, render, useState, useEffect, useRef, useCallback } from '/vendor/preact-htm.js';

// ---- API ---------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let onSignedOut = () => {};

/** Calls the API. Returns { data, batchId } where batchId names the change, for Undo. */
async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Can't reach the server. Are you offline?");
  }
  const data = await res.json().catch(() => null);
  if (res.status === 401 && path !== '/api/login') onSignedOut();
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Something went wrong (${res.status})`);
  return { data, batchId: res.headers.get('x-laterbase-batch') };
}

// ---- Helpers -----------------------------------------------------------------

const projectTag = (name) =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');

const TAG_RE = /(^|\s)#([\p{L}\p{N}_-]+)/gu;

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A YYYY-MM-DD date some days on from another. */
const addDays = (iso, days) => {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const dayFormat = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const timeFormat = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

function dueLabel(dueDate) {
  const today = todayIso();
  const text = dayFormat.format(new Date(`${dueDate}T12:00:00`));
  if (dueDate < today) return { text: `Overdue · ${text}`, tone: 'overdue' };
  if (dueDate === today) return { text: 'Today', tone: 'today' };
  return { text, tone: '' };
}

const shortDate = (iso) => dayFormat.format(new Date(`${iso}T12:00:00`));
/** Whole days from today to a date (negative once it's passed). */
const daysUntil = (iso) => Math.round((new Date(`${iso}T12:00:00`) - new Date(`${todayIso()}T12:00:00`)) / 86_400_000);

/** A project's event or deadline: "Sat 19 Dec · 16 days". */
function targetLabel(iso) {
  const n = daysUntil(iso);
  const when = n === 0 ? 'today' : n === 1 ? 'tomorrow' : n > 0 ? `${n} days` : 'passed';
  return { text: `${shortDate(iso)} · ${when}`, tone: n < 0 ? 'overdue' : n <= 7 ? 'today' : '' };
}

const REPEAT_LABELS = {
  daily: 'Every day',
  weekly: 'Every week',
  fortnightly: 'Every 2 weeks',
  monthly: 'Every month',
  quarterly: 'Every 3 months',
  yearly: 'Every year',
};

/** Web links in some text (notes), without trailing punctuation. */
const linksIn = (text) => [...new Set((text.match(/https?:\/\/[^\s<>"]+/g) ?? []).map((u) => u.replace(/[.,;:!?)\]]+$/, '')))];
const linkName = (url) => {
  try {
    const u = new URL(url);
    const tail = u.pathname.split('/').filter(Boolean).at(-1);
    return tail ? `${u.hostname} · ${decodeURIComponent(tail)}` : u.hostname;
  } catch {
    return url;
  }
};

function usePersistentState(key, initial) {
  const [value, setValue] = useState(() => {
    try {
      const stored = localStorage.getItem(key);
      return stored === null ? initial : JSON.parse(stored);
    } catch {
      return initial;
    }
  });
  useEffect(() => localStorage.setItem(key, JSON.stringify(value)), [key, value]);
  return [value, setValue];
}

/** Wide screens get a sidebar and open tasks in a side panel instead of a sheet. */
const DESKTOP = '(min-width: 1100px)';

function useMedia(query) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const onChange = () => setMatches(list.matches);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

// ---- Icons -------------------------------------------------------------------

const ICON_PATHS = {
  plus: html`<path d="M9 3.5v11M3.5 9h11" />`,
  close: html`<path d="M4.5 4.5l9 9M13.5 4.5l-9 9" />`,
  chevron: html`<path d="M5 7l4 4 4-4" />`,
  more: html`<circle cx="4" cy="9" r="1.1" /><circle cx="9" cy="9" r="1.1" /><circle cx="14" cy="9" r="1.1" />`,
  tick: html`<path d="M4 9.4l3.2 3.2L14 5.6" />`,
  tasks: html`<rect x="2.5" y="3" width="13" height="12" rx="3" /><path d="M5.5 7l1.5 1.5L9.5 6M11 7.5h2M5.5 11.5h7" />`,
  history: html`<path d="M3 9a6 6 0 1 0 1.8-4.3M3 3v3h3" /><path d="M9 6v3.2l2 1.3" />`,
  settings: html`<path d="M3 5h7M13 5h2M3 13h2M8 13h7" /><circle cx="11.5" cy="5" r="1.6" /><circle cx="6.5" cy="13" r="1.6" />`,
  newTask: html`<path d="M3 4.5h8M3 8.5h8M3 12.5h4.5" /><path d="M13.5 10v6M10.5 13h6" />`,
  clarity: html`<circle cx="9" cy="9" r="3" /><path d="M9 1.8v2M9 14.2v2M1.8 9h2M14.2 9h2M3.9 3.9l1.4 1.4M12.7 12.7l1.4 1.4M3.9 14.1l1.4-1.4M12.7 5.3l1.4-1.4" />`,
  claude: html`<path d="M9 1.5l1.9 5.6 5.6 1.9-5.6 1.9L9 16.5l-1.9-5.6L1.5 9l5.6-1.9z" />`,
  import: html`<path d="M9 2.5v9M5.5 8L9 11.5 12.5 8M3 13.5v1.5h12v-1.5" />`,
  lock: html`<rect x="3.5" y="8" width="11" height="7.5" rx="2" /><path d="M6 8V5.8a3 3 0 0 1 6 0V8" />`,
  globe: html`<circle cx="9" cy="9" r="6.5" /><path d="M2.5 9h13M9 2.5c2 2.2 2 10.8 0 13M9 2.5c-2 2.2-2 10.8 0 13" />`,
  key: html`<circle cx="6" cy="9" r="3" /><path d="M9 9h6.5M13 9v2.5M15.5 9v2" />`,
  grip: html`<circle cx="6.5" cy="4.5" r="1.1" /><circle cx="11.5" cy="4.5" r="1.1" /><circle cx="6.5" cy="9" r="1.1" /><circle cx="11.5" cy="9" r="1.1" /><circle cx="6.5" cy="13.5" r="1.1" /><circle cx="11.5" cy="13.5" r="1.1" />`,
  flag: html`<path d="M4 16V2.5M4 3h9l-2 3.5 2 3.5H4" />`,
  search: html`<circle cx="8" cy="8" r="5" /><path d="M11.8 11.8l3.7 3.7" />`,
  repeat: html`<path d="M3 8V7a3 3 0 0 1 3-3h8.5M12.5 1.8L14.7 4l-2.2 2.2M15 10v1a3 3 0 0 1-3 3H3.5M5.5 16.2L3.3 14l2.2-2.2" />`,
  snooze: html`<path d="M14.5 11.3A6.2 6.2 0 0 1 6.7 3.5a6.2 6.2 0 1 0 7.8 7.8z" />`,
  link: html`<path d="M7.5 10.5l3-3M8.2 5.3l1.3-1.3a3 3 0 0 1 4.2 4.2l-1.3 1.3M9.8 12.7L8.5 14a3 3 0 0 1-4.2-4.2l1.3-1.3" />`,
  theme: html`<circle cx="9" cy="9" r="6.5" /><path d="M9 2.5a6.5 6.5 0 0 1 0 13z" fill="currentColor" />`,
  bell: html`<path d="M4.5 12.5V8a4.5 4.5 0 0 1 9 0v4.5l1.5 1.5H3zM7.5 16a1.6 1.6 0 0 0 3 0" />`,
  database: html`<ellipse cx="9" cy="4.5" rx="5.5" ry="2" /><path d="M3.5 4.5v9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2v-9M3.5 9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2" />`,
};

/** A stroke icon on an 18px grid; it takes the text colour. */
const Icon = ({ name, size = 18 }) =>
  html`<svg class=${`i i-${name}`} width=${size} height=${size} viewBox="0 0 18 18" aria-hidden="true">
    ${ICON_PATHS[name]}
  </svg>`;

const Wordmark = ({ tag = 'p' }) =>
  html`<${tag} class="wordmark"><span class="the">The</span><span>Laterbase<span class="dot">.</span></span></${tag}>`;

/** The Inbox only shows when something in it still needs filing; an empty one stays out of the way. */
const inboxHasTasks = (board) => board.inbox.some((t) => t.status === 'open' || t.status === 'deferred');

// ---- App ---------------------------------------------------------------------

function App() {
  const [session, setSession] = useState(null);

  const checkSession = useCallback(async () => {
    try {
      setSession((await api('GET', '/api/session')).data);
    } catch (err) {
      setSession({ authenticated: false, passwordSet: true, error: err.message });
    }
  }, []);

  useEffect(() => {
    onSignedOut = () => setSession((s) => ({ ...s, authenticated: false }));
    checkSession();
  }, []);

  if (!session) return html`<p class="loading">Loading…</p>`;
  // First run, or signed in with setup not finished: the setup screens.
  if (session.setupNeeded || (session.authenticated && session.setupComplete === false)) {
    return html`<${Setup} session=${session} onDone=${checkSession} />`;
  }
  if (!session.authenticated) return html`<${Login} session=${session} onLogin=${checkSession} />`;
  return html`<${Main} onLogout=${checkSession} />`;
}

function Login({ session, onLogin }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState(session.error ?? '');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/login', { password });
      onLogin();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return html`
    <main class="login">
      <img src="/icons/icon.svg" alt="" width="56" height="56" />
      <h1>The Laterbase<span class="accent">.</span></h1>
      <p class="tagline">Stick it on the laterbase.</p>
      <form onSubmit=${submit}>
            <label for="password">Password</label>
            <input
              id="password"
              type="password"
              autocomplete="current-password"
              value=${password}
              onInput=${(e) => setPassword(e.target.value)}
              autofocus
              required
            />
            <button class="primary" disabled=${busy}>${busy ? 'Signing in…' : 'Sign in'}</button>
            ${error && html`<p class="error" role="alert">${error}</p>`}
          </form>
      <details class="forgot">
        <summary>Forgotten your password?</summary>
        <p>On your server, in the Laterbase folder, run this and choose a new one:</p>
        <${CopyField} value="docker compose exec laterbase node src/cli/set-password.ts" label="Command to reset the password" />
        <p class="hint">Running it on your own computer? Use <code>npm run set-password</code> instead.</p>
      </details>
    </main>
  `;
}

function Main({ onLogout }) {
  const [board, setBoard] = useState(null);
  const [allProjects, setAllProjects] = useState([]);
  const [error, setError] = useState('');
  // A reminder notification opens the app at /#clarity.
  const [view, setView] = useState(() => {
    if (location.hash !== '#clarity') return 'tasks';
    history.replaceState(null, '', location.pathname);
    return 'clarity';
  });
  const [showFinished, setShowFinished] = usePersistentState('laterbase.showFinished', false);
  const [collapsed, setCollapsed] = usePersistentState('laterbase.collapsed', {});
  const [openTaskId, setOpenTaskId] = useState(null);
  const [openProjectId, setOpenProjectId] = useState(null);
  /** Open the project sheet straight into Plan (for a project just made). */
  const [planFirst, setPlanFirst] = useState(false);
  const [newTask, setNewTask] = useState(null);
  const [sorting, setSorting] = useState(null);
  const [prioritising, setPrioritising] = useState(null);
  const [ai, setAi] = useState(false);
  const [toast, setToast] = useState(null);

  // Whether Claude can help (a key is set): checked again whenever the board shows.
  const onBoard = view === 'tasks' || view === 'clarity' || view === 'search';
  useEffect(() => {
    if (!onBoard) return;
    api('GET', '/api/settings').then(
      (r) => setAi(r.data.ai.available && r.data.ai.keySet),
      () => {},
    );
  }, [onBoard]);

  const load = useCallback(async () => {
    try {
      const status = showFinished ? 'open,deferred,done' : 'open,deferred';
      const [b, p] = await Promise.all([
        api('GET', `/api/board?status=${status}&includeArchived=${showFinished}`),
        api('GET', '/api/projects'),
      ]);
      setBoard(b.data);
      setAllProjects(p.data);
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, [showFinished]);

  useEffect(() => {
    if (onBoard) load();
  }, [load, onBoard]);

  // Pick up changes made elsewhere (Claude, another device) when coming back to the app.
  useEffect(() => {
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  /** Run a change, refresh, and offer Undo. */
  const act = useCallback(
    async (method, path, body, message) => {
      try {
        const result = await api(method, path, body);
        await load();
        const text = typeof message === 'function' ? message(result.data) : message;
        if (text) setToast({ text, batchId: result.batchId, key: Date.now() });
        return result.data;
      } catch (err) {
        setToast({ text: err.message, error: true, key: Date.now() });
        return null;
      }
    },
    [load],
  );

  /** Shows a new order straight away, then saves it. */
  const reorderProjects = (ids) => {
    setBoard((b) => {
      const rank = new Map(ids.map((id, i) => [id, i]));
      const rest = b.projects.filter((p) => !rank.has(p.id));
      const moved = b.projects.filter((p) => rank.has(p.id)).sort((x, y) => rank.get(x.id) - rank.get(y.id));
      return { ...b, projects: [...moved, ...rest] };
    });
    return act('POST', '/api/projects/order', { ids }).then((ok) => ok ?? load());
  };
  /** list is 'inbox', a project id, or (for sub-tasks) the parent task's id. */
  const reorderTasks = (list, ids, parentId) => {
    const find = (id) =>
      [...board.inbox, ...board.projects.flatMap((p) => p.tasks)].find((t) => t.id === id);
    if (parentId !== null) {
      const parent = find(parentId);
      setBoard((b) => {
        const byId = new Map(parent.subtasks.map((s) => [s.id, s]));
        const fix = (tasks) =>
          tasks.map((t) => (t.id === parentId ? { ...t, subtasks: ids.map((id) => byId.get(id)) } : t));
        return { inbox: fix(b.inbox), projects: b.projects.map((p) => ({ ...p, tasks: fix(p.tasks) })) };
      });
      return act('POST', '/api/tasks/order', { ids, projectId: parent.projectId, parentId }).then((ok) => ok ?? load());
    }
    const projectId = list === 'inbox' ? null : Number(list);
    // Dropped on a folded list: it goes at the end.
    const current = projectId === null ? board.inbox : board.projects.find((p) => p.id === projectId).tasks;
    ids = [...current.map((t) => t.id).filter((id) => !ids.includes(id)), ...ids];
    const tasks = ids.map(find);
    const arriving = tasks.filter((t) => t.projectId !== projectId);
    setBoard((b) => {
      const keep = (ts) => ts.filter((t) => !ids.includes(t.id));
      const placed = tasks.map((t) => ({ ...t, projectId }));
      return {
        inbox: projectId === null ? placed : keep(b.inbox),
        projects: b.projects.map((p) => ({ ...p, tasks: p.id === projectId ? placed : keep(p.tasks) })),
      };
    });
    const where = projectId === null ? 'the Inbox' : allProjects.find((p) => p.id === projectId)?.name;
    return act('POST', '/api/tasks/order', { ids, projectId }, arriving.length ? `Moved to ${where}` : null).then(
      (ok) => ok ?? load(),
    );
  };

  const undo = async (batchId) => {
    setToast(null);
    await act('POST', `/api/batches/${batchId}/undo`, undefined, 'Undone');
  };

  const logout = async () => {
    await api('POST', '/api/logout').catch(() => {});
    onLogout();
  };

  const tasksById = new Map();
  if (board) {
    const all = [...board.inbox, ...board.projects.flatMap((p) => p.tasks)];
    for (const t of all) {
      tasksById.set(t.id, t);
      for (const s of t.subtasks) tasksById.set(s.id, s);
    }
  }
  /** Opens the new-task form, with a project already chosen (null for the Inbox). */
  /** One sheet or panel at a time: closes the others. */
  const closeSheets = () => {
    setOpenTaskId(null);
    setOpenProjectId(null);
    setNewTask(null);
    setSorting(null);
    setPrioritising(null);
  };
  const openNewTask = (projectId = null) => {
    closeSheets();
    setNewTask({ projectId, key: Date.now() });
  };
  /** Sort the Inbox with Claude, in its own sheet. */
  const openSort = () => {
    closeSheets();
    setSorting(Date.now());
  };
  /** Work out the week's priorities with Claude. */
  const openPrioritise = () => {
    closeSheets();
    setPrioritising(Date.now());
  };
  const ctx = {
    act,
    allProjects,
    openTaskId,
    setOpenTaskId: (id) => {
      if (id !== null) closeSheets();
      setOpenTaskId(id);
    },
    setOpenProjectId: (id, plan = false) => {
      if (id !== null) closeSheets();
      setPlanFirst(plan);
      setOpenProjectId(id);
    },
    collapsed,
    setCollapsed,
    openNewTask,
    openSort,
    openPrioritise,
    reorderTasks,
    reorderProjects,
    ai,
  };

  const active = board?.projects.filter((p) => p.status === 'active') ?? [];
  const deferred = board?.projects.filter((p) => p.status === 'deferred') ?? [];
  const archived = board?.projects.filter((p) => p.status === 'archived') ?? [];
  const panelOpen =
    openTaskId !== null || openProjectId !== null || newTask !== null || sorting !== null || prioritising !== null;

  /** From the sidebar: show the board, unfold that list and scroll to it. */
  const jumpTo = (key) => {
    setView('tasks');
    setCollapsed((c) => ({ ...c, [key]: false }));
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        document.getElementById(`section-${key}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
      ),
    );
  };

  const showFinishedToggle = html`<label class="toggle">
    <input type="checkbox" checked=${showFinished} onChange=${(e) => setShowFinished(e.target.checked)} />
    Show done tasks and archived projects
  </label>`;

  return html`
    <div class=${`shell ${panelOpen ? 'panel-open' : ''}`}>
      <header class="topbar">
        <${Wordmark} tag="h1" />
        <nav class="tabs" aria-label="Views">
          ${VIEWS.map(
            (v) => html`<button
              class=${`tab ${v.minor ? 'minor' : ''} ${view === v.id ? 'on' : ''}`}
              aria-current=${view === v.id ? 'page' : undefined}
              aria-label=${v.label}
              title=${v.label}
              onClick=${() => setView(v.id)}
            >
              <${Icon} name=${v.icon} size=${16} /><span class="tab-label">${v.label}</span>
            </button>`,
          )}
        </nav>
      </header>

      <${Sidebar}
        onPrioritise=${ai ? openPrioritise : null}
        view=${view}
        setView=${setView}
        board=${board}
        onJump=${jumpTo}
        toggle=${showFinishedToggle}
        onLogout=${logout}
      />

      <div class="content">
        ${view === 'history'
          ? html`<${History} act=${act} />`
          : view === 'search'
          ? html`<${Search} ctx=${ctx} board=${board} />`
          : view === 'settings'
          ? html`<${SettingsPage} onLogout=${logout} onChanged=${load} />`
          : view === 'clarity'
          ? html`<main class="board clarity">
              ${error && html`<p class="error" role="alert">${error} <button class="link" onClick=${load}>Retry</button></p>`}
              ${!board ? !error && html`<p class="loading">Loading…</p>` : html`<${Clarity} board=${board} ctx=${ctx} onJump=${jumpTo} />`}
            </main>`
          : html`
              <main class="board">
                <${QuickAdd} projects=${active.concat(deferred)} act=${act} ai=${ai} onNewTask=${() => openNewTask(null)} />
                ${error && html`<p class="error" role="alert">${error} <button class="link" onClick=${load}>Retry</button></p>`}
                ${!board
                  ? !error && html`<p class="loading">Loading…</p>`
                  : html`
                      ${inboxHasTasks(board) &&
                      html`<${Section} id="inbox" title="Inbox" tasks=${board.inbox} ctx=${ctx} inbox />`}
                      <div class="projects" data-drop="project" data-list="projects">
                        ${active.map((p) => html`<${Section} key=${p.id} id=${p.id} project=${p} tasks=${p.tasks} ctx=${ctx} />`)}
                      </div>
                      <${NewProject} act=${act} ai=${ai} onPlan=${(id) => ctx.setOpenProjectId(id, true)} />
                      ${deferred.length > 0 &&
                      html`<h2 class="group">Deferred projects</h2>
                        ${deferred.map(
                          (p) => html`<${Section} key=${p.id} id=${p.id} project=${p} tasks=${p.tasks} ctx=${ctx} defaultCollapsed />`,
                        )}`}
                      ${archived.length > 0 &&
                      html`<h2 class="group">Archived projects</h2>
                        ${archived.map(
                          (p) => html`<${Section} key=${p.id} id=${p.id} project=${p} tasks=${p.tasks} ctx=${ctx} defaultCollapsed />`,
                        )}`}
                      <div class="board-toggle">${showFinishedToggle}</div>
                    `}
              </main>
            `}
      </div>
    </div>

    ${openTaskId !== null &&
    html`<${TaskSheet}
      key=${openTaskId}
      taskId=${openTaskId}
      knownTask=${tasksById.get(openTaskId)}
      ctx=${ctx}
      onClose=${() => setOpenTaskId(null)}
    />`}
    ${newTask !== null &&
    html`<${NewTaskSheet}
      key=${newTask.key}
      projectId=${newTask.projectId}
      ctx=${ctx}
      onClose=${() => setNewTask(null)}
    />`}
    ${openProjectId !== null &&
    html`<${ProjectSheet}
      key=${openProjectId}
      project=${allProjects.find((p) => p.id === openProjectId)}
      act=${act}
      ai=${ai}
      startPlanning=${planFirst}
      onClose=${() => setOpenProjectId(null)}
    />`}
    ${sorting !== null && html`<${SortInbox} key=${sorting} ctx=${ctx} onClose=${() => setSorting(null)} />`}
    ${prioritising !== null &&
    html`<${PrioritiseSheet} key=${prioritising} ctx=${ctx} onClose=${() => setPrioritising(null)} />`}
    ${toast && html`<${Toast} toast=${toast} onUndo=${undo} onDone=${() => setToast(null)} />`}
  `;
}

const VIEWS = [
  { id: 'tasks', label: 'Tasks', icon: 'tasks' },
  { id: 'clarity', label: 'Clarity', icon: 'clarity' },
  // On narrow phones the minor ones show as icons only, so all the tabs fit.
  // In the sidebar, Search sits with Tasks and Clarity; History and Settings at the bottom.
  { id: 'search', label: 'Search', icon: 'search', minor: true, top: true },
  { id: 'history', label: 'History', icon: 'history', minor: true },
  { id: 'settings', label: 'Settings', icon: 'settings', minor: true },
];

const openCount = (tasks) => tasks.filter((t) => t.status === 'open').length;

/**
 * Wide screens only (CSS hides it otherwise): the main views, every list with its
 * open count and the board toggle, and at the bottom History, Settings and sign-out.
 */
function Sidebar({ view, setView, board, onJump, toggle, onLogout, onPrioritise }) {
  const projects = board?.projects ?? [];
  const list = (key, name, tasks, kind) => html`<li>
    <button class=${`list-link ${kind}`} onClick=${() => onJump(key)}>
      <span class="list-mark" aria-hidden="true"></span>
      <span class="list-name">${name}</span>
      <span class="list-count">${openCount(tasks) || ''}</span>
    </button>
  </li>`;
  const active = projects.filter((p) => p.status === 'active');
  const deferred = projects.filter((p) => p.status === 'deferred');
  // The main views sit at the top; History and Settings at the bottom.
  const nav = (views, label) => html`<nav class="side-nav" aria-label=${label}>
    ${views.map(
      (v) => html`<button
        class=${view === v.id ? 'on' : ''}
        aria-current=${view === v.id ? 'page' : undefined}
        onClick=${() => setView(v.id)}
      >
        <${Icon} name=${v.icon} />${v.label}
      </button>`,
    )}
  </nav>`;
  return html`<aside class="sidebar">
    <${Wordmark} />
    ${onPrioritise &&
    html`<div class="side-actions">
      <button class="ai-button" onClick=${onPrioritise}><${Icon} name="claude" size=${14} />Prioritise</button>
    </div>`}
    ${nav(VIEWS.filter((v) => !v.minor || v.top), 'Views')}
    ${board &&
    html`<nav class="side-lists" aria-label="Lists">
        <h2>Lists</h2>
        <ul>
          ${inboxHasTasks(board) && list('inbox', 'Inbox', board.inbox, 'inbox')}
          ${active.map((p) => list(String(p.id), p.name, p.tasks, 'project'))}
        </ul>
        ${deferred.length > 0 &&
        html`<h2>Deferred</h2>
          <ul class="deferred">
            ${deferred.map((p) => list(String(p.id), p.name, p.tasks, 'project'))}
          </ul>`}
        <div class="side-toggle">${toggle}</div>
      </nav>`}
    <div class="side-bottom">
      ${nav(VIEWS.filter((v) => v.minor && !v.top), 'History and settings')}
      ${board &&
      html`<div class="side-foot">
        <button class="link quiet" onClick=${onLogout}>Sign out of this device</button>
      </div>`}
    </div>
  </aside>`;
}

// ---- Quick add ---------------------------------------------------------------

/**
 * Claude's answer as text: paragraphs, "- " bullet lines and **bold**, nothing else.
 * Built as elements (never HTML), so whatever Claude writes stays text.
 */
function AnswerText({ text }) {
  const inline = (line) =>
    line.split(/(\*\*[^*]+\*\*)/g).map((part) => (/^\*\*[^*]+\*\*$/.test(part) ? html`<strong>${part.slice(2, -2)}</strong>` : part));
  const blocks = [];
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const last = blocks.at(-1);
    if (!line.trim()) blocks.push(null);
    else if (bullet) {
      if (last?.kind === 'list') last.items.push(bullet[1]);
      else blocks.push({ kind: 'list', items: [bullet[1]] });
    } else if (last?.kind === 'para') last.lines.push(line.replace(/^#+\s*/, ''));
    else blocks.push({ kind: 'para', lines: [line.replace(/^#+\s*/, '')] });
  }
  return html`<div class="answer-text">
    ${blocks.filter(Boolean).map((b) =>
      b.kind === 'list'
        ? html`<ul>${b.items.map((item) => html`<li>${inline(item)}</li>`)}</ul>`
        : html`<p>${b.lines.map((l, i) => html`${i > 0 && html`<br />`}${inline(l)}`)}</p>`,
    )}
  </div>`;
}

/**
 * The add-task bar. With a Claude key, Enter asks Claude to read what was typed
 * and shows its suggestion as an editable card: nothing is added until "Add".
 * A question about the lists ("what's due this month?") gets Claude's answer
 * instead, in a card that changes nothing.
 * Without a key, Enter adds it straight away (a #tag files it under a project).
 */
function QuickAdd({ projects, act, ai, onNewTask }) {
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [suggestion, setSuggestion] = useState(null);
  /** Claude's answer to a question typed in the bar: { question, text }. */
  const [answer, setAnswer] = useState(null);
  const [error, setError] = useState('');
  const input = useRef(null);

  const tags = new Map(projects.map((p) => [projectTag(p.name), p]));
  const typedTags = [...text.matchAll(TAG_RE)].map((m) => m[2].toLowerCase());
  // Same matching as the server: ignore punctuation; a unique 3+ letter prefix is enough.
  const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const matchedIds = new Set(
    typedTags.flatMap((tag) => {
      const want = norm(tag);
      const exact = projects.filter((p) => norm(p.name) === want);
      if (exact.length) return exact.map((p) => p.id);
      const prefixed = want.length >= 3 ? projects.filter((p) => norm(p.name).startsWith(want)) : [];
      return prefixed.length === 1 ? [prefixed[0].id] : [];
    }),
  );

  const pick = (project) => {
    const tag = projectTag(project.name);
    const already = matchedIds.has(project.id);
    // One project per task: drop any project tag already typed (even half-typed), keep other words.
    const isProjectTag = (t) => tags.has(t.toLowerCase()) || projects.some((p) => norm(p.name).startsWith(norm(t)));
    const rest = text.replace(TAG_RE, (m, space, t) => (isProjectTag(t) ? space : m)).trim();
    setText(already ? rest : `${rest} #${tag}`.trimStart());
    input.current?.focus();
  };

  const done = (result) => {
    if (!result) return;
    setText('');
    setSuggestion(null);
    setAnswer(null);
    input.current?.focus();
  };

  /** Adds the text as typed, by the #tag rules. */
  const addAsTyped = async (typed = text) => {
    setBusy(true);
    const result = await act('POST', '/api/quick-add', { text: typed }, (r) => {
      const where = r.project ? r.project.name : 'Inbox';
      const extra = r.unmatchedTags.length ? ` (no project called #${r.unmatchedTags[0]})` : '';
      return `Added to ${where}${extra}`;
    });
    setBusy(false);
    done(result);
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!text.trim() || busy) return;
    if (!ai) return addAsTyped();
    setBusy(true);
    setError('');
    setAnswer(null);
    try {
      const { data } = await api('POST', '/api/quick-add/read', { text, today: todayIso() });
      if (data.answer) {
        setAnswer({ question: text.trim(), text: data.answer });
        setText('');
        return;
      }
      setSuggestion({
        readBy: data.readBy,
        notice: data.notice,
        tasks: data.tasks.map((t) => ({
          key: nextKey(),
          title: t.title,
          projectId: t.projectId === null ? '' : String(t.projectId),
          dueDate: t.dueDate ?? '',
          notes: t.notes,
          atTop: t.position === 'top',
          subtasks: t.subtasks.map((title) => ({ key: nextKey(), title })),
        })),
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const edit = (fn) =>
    setSuggestion((s) => {
      const tasks = structuredClone(s.tasks);
      fn(tasks);
      return { ...s, tasks };
    });

  const confirm = async (e) => {
    e.preventDefault();
    const tasks = suggestion.tasks
      .filter((t) => t.title.trim())
      .map((t) => ({
        title: t.title.trim(),
        projectId: t.projectId === '' ? null : Number(t.projectId),
        dueDate: t.dueDate || null,
        notes: t.notes?.trim() ? t.notes.trim() : null,
        position: t.atTop ? 'top' : 'bottom',
        subtasks: t.subtasks.map((s) => s.title.trim()).filter(Boolean),
      }));
    if (!tasks.length) return;
    setBusy(true);
    const where = (t) => projects.find((p) => p.id === t.projectId)?.name ?? 'Inbox';
    const result = await act('POST', '/api/quick-add/confirm', { tasks }, () =>
      tasks.length === 1 ? `Added to ${where(tasks[0])}` : `Added ${tasks.length} tasks`,
    );
    setBusy(false);
    done(result);
  };

  const count = suggestion?.tasks.filter((t) => t.title.trim()).length ?? 0;
  const hint = ai
    ? '↵ Claude reads it and shows you before adding · #project files it · or ask about your lists'
    : '↵ adds it to the Inbox · #project files it';

  return html`
    <div class=${`quick-add ${suggestion ? 'open' : ''}`}>
      <form class="quick-form" onSubmit=${submit}>
        <div class=${`quick-row ${busy && ai ? 'reading' : ''}`}>
          ${ai && html`<span class="quick-ai" title="Claude reads what you type"><${Icon} name="claude" size=${15} /></span>`}
          <input
            ref=${input}
            type="text"
            enterkeyhint=${ai ? 'go' : 'done'}
            placeholder="Stick it on the laterbase…"
            aria-label=${ai ? 'New task, read by Claude' : 'New task'}
            value=${text}
            onInput=${(e) => setText(e.target.value)}
            onFocus=${() => setFocused(true)}
            onBlur=${() => setFocused(false)}
          />
          <button class="primary add" disabled=${busy || !text.trim()} aria-label=${ai ? 'Read with Claude' : 'Add task'}>
            <${Icon} name="plus" size=${20} />
          </button>
        </div>
        <button type="button" class="new-task" onClick=${onNewTask} aria-label="Add a task with the full form">
          <${Icon} name="newTask" /><span>Add task</span>
        </button>
      </form>
      ${busy && ai && !suggestion && html`<p class="quick-hint reading-hint">Claude is reading it…</p>`}
      ${answer &&
      !busy &&
      html`<section class="suggestion claude answer" aria-label="Claude's answer">
        <div class="suggestion-head">
          <span class="read-by claude"><${Icon} name="claude" size=${11} />Claude answers</span>
          <span class="hint answer-question">${answer.question}</span>
          <button
            type="button"
            class="icon"
            aria-label="Dismiss"
            onClick=${() => {
              setAnswer(null);
              input.current?.focus();
            }}
          >
            <${Icon} name="close" />
          </button>
        </div>
        <${AnswerText} text=${answer.text} />
        <div class="row">
          <button type="button" class="link quiet" onClick=${() => addAsTyped(answer.question)}>Add it as a task instead</button>
        </div>
      </section>`}
      ${error && html`<p class="error quick-error" role="alert">${error}</p>`}
      ${!suggestion && !answer && !busy && focused && html`<p class="quick-hint">${hint}</p>`}
      ${!suggestion &&
      !answer &&
      (focused || text) &&
      projects.length > 0 &&
      html`<div class="chips" aria-label="File under project">
        ${projects.map((p) => {
          const on = matchedIds.has(p.id);
          return html`<button
            type="button"
            class=${on ? 'chip on' : 'chip'}
            onPointerDown=${(e) => e.preventDefault()}
            onClick=${() => pick(p)}
          >
            #${projectTag(p.name)}
          </button>`;
        })}
      </div>`}
      ${suggestion &&
      html`<form class=${`suggestion ${suggestion.readBy}`} onSubmit=${confirm} aria-label="Check before adding">
        <div class="suggestion-head">
          ${suggestion.readBy === 'claude'
            ? html`<span class="read-by claude"><${Icon} name="claude" size=${11} />Claude suggests</span>`
            : html`<span class="read-by">As typed</span>`}
          <span class="hint">Change anything, then add.</span>
          <button
            type="button"
            class="icon"
            aria-label="Dismiss"
            onClick=${() => {
              setSuggestion(null);
              input.current?.focus();
            }}
          >
            <${Icon} name="close" />
          </button>
        </div>
        ${suggestion.notice && html`<p class="callout">${suggestion.notice}</p>`}
        <ul class="suggestion-tasks">
          ${suggestion.tasks.map(
            (t, i) => html`<li key=${t.key}>
              <div class="suggestion-title">
                <input
                  type="text"
                  value=${t.title}
                  aria-label="Task"
                  placeholder="Task"
                  onInput=${(e) => edit((ts) => (ts[i].title = e.target.value))}
                />
                ${suggestion.tasks.length > 1 &&
                html`<button
                  type="button"
                  class="icon"
                  aria-label=${`Remove ${t.title || 'this task'}`}
                  onClick=${() => edit((ts) => ts.splice(i, 1))}
                >
                  <${Icon} name="close" size=${16} />
                </button>`}
              </div>
              <div class="suggestion-fields">
                <label>
                  <span>Project</span>
                  <select value=${t.projectId} onChange=${(e) => edit((ts) => (ts[i].projectId = e.target.value))}>
                    <option value="">Inbox</option>
                    ${projects.map((p) => html`<option value=${String(p.id)}>${p.name}</option>`)}
                  </select>
                </label>
                <label>
                  <span>Due</span>
                  <input
                    type="date"
                    value=${t.dueDate}
                    onInput=${(e) => edit((ts) => (ts[i].dueDate = e.target.value))}
                  />
                </label>
              </div>
              <label class="toggle suggestion-top">
                <input type="checkbox" checked=${!!t.atTop} onChange=${(e) => edit((ts) => (ts[i].atTop = e.target.checked))} />
                Put it at the top of ${projects.find((p) => String(p.id) === t.projectId)?.name ?? 'the Inbox'}
              </label>
              ${t.notes !== null &&
              html`<label class="suggestion-notes">
                <span>Notes</span>
                <textarea rows="2" value=${t.notes} onInput=${(e) => edit((ts) => (ts[i].notes = e.target.value))}></textarea>
              </label>`}
              ${t.subtasks.length > 0 &&
              html`<ul class="suggestion-subtasks" aria-label="Sub-tasks">
                ${t.subtasks.map(
                  (s, si) => html`<li key=${s.key}>
                    <input
                      type="text"
                      value=${s.title}
                      aria-label="Sub-task"
                      onInput=${(e) => edit((ts) => (ts[i].subtasks[si].title = e.target.value))}
                    />
                    <button
                      type="button"
                      class="icon"
                      aria-label=${`Remove ${s.title || 'this sub-task'}`}
                      onClick=${() => edit((ts) => ts[i].subtasks.splice(si, 1))}
                    >
                      <${Icon} name="close" size=${16} />
                    </button>
                  </li>`,
                )}
              </ul>`}
            </li>`,
          )}
        </ul>
        <div class="row">
          <button class="primary" disabled=${busy || count === 0}>
            ${busy ? 'Adding…' : count > 1 ? `Add ${count} tasks` : 'Add task'}
          </button>
          ${suggestion.readBy === 'claude' && html`<button type="button" disabled=${busy} onClick=${() => addAsTyped()}>Add as typed</button>`}
        </div>
      </form>`}
    </div>
  `;
}

// ---- Drag to reorder ---------------------------------------------------------

/*
 * Drag by a grip, with a mouse, pen or finger. A list is an element with
 * data-drop="<kind>" and data-list="<key>"; its items have data-drag="<kind>"
 * and data-id. An item can be dropped in any list of its own kind, and onDrop
 * gets that list's key and its ids in their new order.
 */

const listOf = (el, kind) => el.closest(`[data-drop="${kind}"]`);
const itemsIn = (list, kind) =>
  [...list.querySelectorAll(`[data-drag="${kind}"]`)].filter((el) => listOf(el, kind) === list);
const idsOf = (els) => els.map((el) => Number(el.dataset.id));

function startDrag(e, onDrop) {
  if (e.button !== 0) return;
  const grip = e.currentTarget;
  const item = grip.closest('[data-drag]');
  const kind = item.dataset.drag;
  const home = listOf(item, kind);
  const before = idsOf(itemsIn(home, kind));
  e.preventDefault();
  grip.focus({ preventScroll: true });

  const start = { x: e.clientX, y: e.clientY };
  const rect = item.getBoundingClientRect();
  const ghost = item.cloneNode(true);
  ghost.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
  ghost.removeAttribute('id');
  ghost.classList.add('drag-ghost');
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, { width: `${rect.width}px`, left: `${rect.left}px`, top: `${rect.top}px` });
  const marker = document.createElement('div');
  marker.className = 'drop-marker';
  document.body.append(ghost, marker);
  document.body.classList.add('is-dragging');
  item.classList.add('dragging');

  let pointer = start;
  let target = home;
  let index = before.indexOf(Number(item.dataset.id));
  let moved = false;

  /** Works out where the item would land, and shows it. */
  const place = () => {
    const { x, y } = pointer;
    const hit = [...document.querySelectorAll(`[data-drop="${kind}"]`)].find((l) => {
      const r = l.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    });
    if (hit) target = hit;
    const items = itemsIn(target, kind).filter((el) => el !== item);
    const style = getComputedStyle(target);
    const across = style.display === 'grid' && style.gridTemplateColumns.split(' ').length > 1;
    const box = target.getBoundingClientRect();
    if (items.length === 0) {
      index = 0;
      Object.assign(marker.style, { left: `${box.left}px`, top: `${box.bottom - 3}px`, width: `${box.width}px`, height: '' });
      marker.classList.remove('across');
    } else if (across) {
      // Cards in a grid: before or after the nearest card, by side.
      const dist = (r) => Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
      const rects = items.map((el) => el.getBoundingClientRect());
      const near = rects.reduce((best, r, i) => (dist(r) < dist(rects[best]) ? i : best), 0);
      const r = rects[near];
      const after = x > r.left + r.width / 2;
      index = near + (after ? 1 : 0);
      const gap = parseFloat(style.columnGap) || 0;
      const left = (after ? r.right + gap / 2 : r.left - gap / 2) - 1.5;
      Object.assign(marker.style, { left: `${left}px`, top: `${r.top}px`, width: '', height: `${r.height}px` });
      marker.classList.add('across');
    } else {
      index = items.findIndex((el) => {
        const r = el.getBoundingClientRect();
        return y < r.top + r.height / 2;
      });
      if (index === -1) index = items.length;
      const r = (items[index] ?? items[index - 1]).getBoundingClientRect();
      const line = index < items.length ? r.top : r.bottom;
      Object.assign(marker.style, { left: `${r.left}px`, top: `${line - 1.5}px`, width: `${r.width}px`, height: '' });
      marker.classList.remove('across');
    }
  };

  // Near the top or bottom of the window, scroll it.
  let frame = 0;
  const scroll = () => {
    const edge = 70;
    const { y } = pointer;
    const speed = y < edge ? -(edge - y) / 4 : y > innerHeight - edge ? (y - innerHeight + edge) / 4 : 0;
    if (speed) {
      window.scrollBy(0, speed);
      place();
    }
    frame = requestAnimationFrame(scroll);
  };
  frame = requestAnimationFrame(scroll);

  const onMove = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    pointer = { x: ev.clientX, y: ev.clientY };
    if (!moved && Math.hypot(pointer.x - start.x, pointer.y - start.y) < 4) return;
    moved = true;
    ghost.classList.add('lifted');
    ghost.style.transform = `translate(${pointer.x - start.x}px, ${pointer.y - start.y}px)`;
    place();
  };
  const finish = (drop) => {
    cancelAnimationFrame(frame);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
    ghost.remove();
    marker.remove();
    document.body.classList.remove('is-dragging');
    item.classList.remove('dragging');
    if (!drop || !moved) return;
    const ids = idsOf(itemsIn(target, kind).filter((el) => el !== item));
    ids.splice(index, 0, Number(item.dataset.id));
    if (target === home && ids.join() === before.join()) return;
    onDrop(target.dataset.list, ids);
  };
  const onUp = (ev) => ev.pointerId === e.pointerId && finish(true);
  const onCancel = (ev) => ev.pointerId === e.pointerId && finish(false);
  const onKey = (ev) => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    finish(false);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey, true);
}

/** From the keyboard: arrow up or down moves the item one place in its list. */
function keyMove(e, onDrop) {
  const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const item = e.currentTarget.closest('[data-drag]');
  const kind = item.dataset.drag;
  const list = listOf(item, kind);
  const ids = idsOf(itemsIn(list, kind));
  const from = ids.indexOf(Number(item.dataset.id));
  const to = from + step;
  if (to < 0 || to >= ids.length) return;
  [ids[from], ids[to]] = [ids[to], ids[from]];
  // Keep the keyboard on the grip once the list has moved and been saved.
  const id = item.dataset.id;
  const refocus = () => document.querySelector(`[data-drag="${kind}"][data-id="${id}"] .grip`)?.focus({ preventScroll: true });
  Promise.resolve(onDrop(list.dataset.list, ids)).then(() => requestAnimationFrame(refocus));
}

function Grip({ label, onDrop }) {
  return html`<button
    type="button"
    class="grip"
    aria-label=${label}
    title="Drag to move (or use the arrow keys)"
    onPointerDown=${(e) => startDrag(e, onDrop)}
    onKeyDown=${(e) => keyMove(e, onDrop)}
  >
    <${Icon} name="grip" size=${16} />
  </button>`;
}

// ---- Board -------------------------------------------------------------------

function Section({ id, title, project, tasks, ctx, inbox, empty, defaultCollapsed }) {
  const key = String(id);
  const isCollapsed = ctx.collapsed[key] ?? !!defaultCollapsed;
  const toggle = () => ctx.setCollapsed({ ...ctx.collapsed, [key]: !isCollapsed });
  const count = openCount(tasks);
  const name = title ?? project.name;
  // Tasks can be dragged in and out of the Inbox and active projects; active projects can be reordered.
  const sortable = inbox || project.status === 'active';

  return html`
    <section
      id=${`section-${key}`}
      class=${`section ${inbox ? 'inbox' : 'project'} ${project?.status ?? ''}`}
      data-drag=${!inbox && sortable ? 'project' : undefined}
      data-id=${project?.id}
      data-drop=${sortable ? 'task' : undefined}
      data-list=${key}
    >
      <div class="section-head">
        ${!inbox &&
        sortable &&
        html`<${Grip} label=${`Move project ${name}`} onDrop=${(_, ids) => ctx.reorderProjects(ids)} />`}
        <button class="collapse" aria-expanded=${!isCollapsed} onClick=${toggle}>
          <span class="caret"><${Icon} name="chevron" size=${14} /></span>
          <h2>${name}</h2>
          <span class="count">${count || ''}</span>
        </button>
        ${inbox &&
        count > 0 &&
        (ctx.ai
          ? html`<button class="ai-button sort-chip" onClick=${ctx.openSort}><${Icon} name="claude" size=${12} />Sort</button>`
          : html`<span class="section-note">To sort</span>`)}
        ${(inbox || project?.status !== 'archived') &&
        html`<button class="icon" aria-label=${`Add a task to ${name}`} onClick=${() => ctx.openNewTask(project?.id ?? null)}>
          <${Icon} name="plus" />
        </button>`}
        ${project &&
        html`<button class="icon" aria-label=${`${name} options`} onClick=${() => ctx.setOpenProjectId(project.id)}>
          <${Icon} name="more" />
        </button>`}
      </div>
      ${project?.targetDate &&
      project.status !== 'archived' &&
      html`<div class="section-sub"><${TargetBadge} date=${project.targetDate} /></div>`}
      ${!isCollapsed &&
      html`<ul class="tasks">
        ${tasks.length === 0 && html`<li class="empty">${empty ?? 'Nothing here.'}</li>`}
        ${tasks.map((t) => html`<${TaskRow} key=${t.id} task=${t} ctx=${ctx} inbox=${inbox} sortable=${sortable} />`)}
      </ul>`}
    </section>
  `;
}

/** A project's event or target date, with a countdown. */
function TargetBadge({ date }) {
  const t = targetLabel(date);
  return html`<span class=${`badge target ${t.tone}`} title="Event or target date">${t.text}</span>`;
}

function Check({ task, act }) {
  const done = task.status === 'done';
  const toggle = () =>
    act(
      'PATCH',
      `/api/tasks/${task.id}`,
      { status: done ? 'open' : 'done' },
      done ? 'Reopened' : task.repeat && task.parentId === null ? `Done: ${task.title} · next one added` : `Done: ${task.title}`,
    );
  return html`<button
    class=${`check ${done ? 'done' : ''}`}
    role="checkbox"
    aria-checked=${done}
    aria-label=${done ? `Reopen ${task.title}` : `Mark ${task.title} done`}
    onClick=${toggle}
  ></button>`;
}

/** `where` labels the row with the list it's from, where it's shown outside that list. */
function TaskRow({ task, ctx, inbox, sub, sortable, where }) {
  const due = task.dueDate ? dueLabel(task.dueDate) : null;
  const subtasks = task.subtasks ?? [];
  const fileTo = (e) => {
    const projectId = Number(e.target.value);
    const project = ctx.allProjects.find((p) => p.id === projectId);
    ctx.act('PATCH', `/api/tasks/${task.id}`, { projectId }, `Moved to ${project?.name}`);
  };
  const priority = task.priority != null && task.status !== 'done' && task.status !== 'dropped';
  const snoozed = task.status === 'deferred';
  const hasMeta = priority || snoozed || due || task.notes || task.waitingOn || task.repeat;
  const selected = ctx.openTaskId === task.id;
  return html`
    <li
      class=${`task ${task.status} ${sub ? 'sub' : ''} ${selected ? 'selected' : ''} ${priority ? 'priority' : ''}`}
      data-drag=${sortable ? (sub ? `sub-${task.parentId}` : 'task') : undefined}
      data-id=${task.id}
    >
      <div class="task-row">
        ${sortable &&
        html`<${Grip} label=${`Move ${task.title}`} onDrop=${(list, ids) => ctx.reorderTasks(list, ids, task.parentId)} />`}
        <${Check} task=${task} act=${ctx.act} />
        <button class="title" aria-current=${selected ? 'true' : undefined} onClick=${() => ctx.setOpenTaskId(task.id)}>
          ${where && html`<span class="list-from">${where}</span>`}
          <span class="title-text">${task.title}</span>
          ${hasMeta &&
          html`<span class="badges">
            ${priority && html`<span class="badge priority"><${Icon} name="flag" size=${11} />Priority</span>`}
            ${snoozed &&
            html`<span class="badge snoozed"><${Icon} name="snooze" size=${11} />${task.deferUntil ? `Until ${shortDate(task.deferUntil)}` : 'Snoozed'}</span>`}
            ${task.waitingOn && html`<span class="badge waiting">Waiting on ${task.waitingOn}</span>`}
            ${due && html`<span class=${`badge due ${due.tone}`}>${due.text}</span>`}
            ${task.repeat && html`<span class="badge"><${Icon} name="repeat" size=${11} />${REPEAT_LABELS[task.repeat]}</span>`}
            ${task.notes && html`<span class="badge">${linksIn(task.notes).length ? 'Links' : 'Notes'}</span>`}
          </span>`}
        </button>
        ${inbox &&
        html`<select class="file-to" aria-label=${`Move ${task.title} to a project`} onChange=${fileTo} value="">
          <option value="" disabled>File…</option>
          ${ctx.allProjects
            .filter((p) => p.status !== 'archived')
            .map((p) => html`<option value=${p.id}>${p.name}</option>`)}
        </select>`}
      </div>
      ${subtasks.length > 0 &&
      html`<ul class="subtasks" data-drop=${sortable ? `sub-${task.id}` : undefined} data-list=${task.id}>
        ${subtasks.map((s) => html`<${TaskRow} key=${s.id} task=${s} ctx=${ctx} sub sortable=${sortable} />`)}
      </ul>`}
    </li>
  `;
}

/** A new project by name; with Claude, "Create and plan" goes straight on to planning its tasks. */
function NewProject({ act, ai, onPlan }) {
  const [name, setName] = useState('');
  const [open, setOpen] = useState(false);
  if (!open) return html`<button class="add-project" onClick=${() => setOpen(true)}><${Icon} name="plus" size=${14} />New project</button>`;
  const create = async (plan) => {
    const created = await act('POST', '/api/projects', { name }, (p) => `Created ${p.name}`);
    if (created) {
      setName('');
      setOpen(false);
      if (plan) onPlan(created.id);
    }
  };
  const submit = (e) => {
    e.preventDefault();
    create(false);
  };
  return html`<form class="inline-form" onSubmit=${submit}>
    <input
      type="text"
      placeholder="Project name"
      aria-label="Project name"
      value=${name}
      onInput=${(e) => setName(e.target.value)}
      autofocus
    />
    <button class="primary" disabled=${!name.trim()}>Create</button>
    ${ai &&
    html`<button type="button" class="ai-button" disabled=${!name.trim()} onClick=${() => create(true)}>
      <${Icon} name="claude" size=${14} />Create and plan
    </button>`}
    <button type="button" class="link" onClick=${() => setOpen(false)}>Cancel</button>
  </form>`;
}

// ---- Sheets (dialogs) ----------------------------------------------------------

/**
 * A bottom sheet on phones. On wide screens it's a panel beside the board instead,
 * so the board stays usable: pick another task and the panel follows.
 */
function Sheet({ title, onClose, children }) {
  const ref = useRef(null);
  const panel = useMedia(DESKTOP);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog.open) dialog.close();
    if (panel) dialog.show();
    else dialog.showModal();
    const onCancel = (e) => {
      e.preventDefault();
      onClose();
    };
    // A panel isn't modal, so Escape doesn't reach it as a cancel event.
    const onKey = (e) => e.key === 'Escape' && !e.defaultPrevented && onClose();
    dialog.addEventListener('cancel', onCancel);
    if (panel) document.addEventListener('keydown', onKey);
    return () => {
      dialog.removeEventListener('cancel', onCancel);
      document.removeEventListener('keydown', onKey);
    };
  }, [panel]);
  // Clicking the backdrop (the dialog element itself, outside its content) closes it.
  const onClick = (e) => e.target === ref.current && onClose();
  return html`<dialog ref=${ref} class=${panel ? 'sheet panel' : 'sheet'} onClick=${onClick} aria-label=${title}>
    <div class="sheet-body">
      <div class="sheet-head">
        <h2><span class="dot" aria-hidden="true"></span>${title}</h2>
        <button class="icon" aria-label="Close" onClick=${onClose}><${Icon} name="close" /></button>
      </div>
      ${children}
    </div>
  </dialog>`;
}

// ---- Tidy with Claude: shared bits ------------------------------------------------

function AiButton({ busy, disabled, onClick, children }) {
  return html`<button type="button" class="ai-button" disabled=${busy || disabled} onClick=${onClick}>
    <${Icon} name="claude" size=${14} />${busy ? 'Claude is thinking…' : children}
  </button>`;
}

/** Says the form now holds Claude's suggestion, with a way back. */
function AiBanner({ onUndo, children }) {
  return html`<div class="ai-banner">
    <span class="read-by claude"><${Icon} name="claude" size=${11} />Claude's suggestion</span>
    <span class="hint">${children ?? 'Filled in below. Change anything, then save.'}</span>
    <button type="button" class="link" onClick=${onUndo}>Undo</button>
  </div>`;
}

/** Sub-tasks still to be added: editable rows, each removable, plus "Add a sub-task". */
/** Claude at work: what it's doing, with a gentle pulse. */
const Thinking = ({ children }) => html`<p class="status thinking"><span class="pulse" aria-hidden="true"></span>${children}</p>`;

/**
 * Under a suggestion: tell Claude what to change, and it revises the
 * suggestion as it stands (your own edits included). "Back" restores the one
 * before. Nothing is changed on the list either way.
 */
function ChangeIt({ busy, onAsk, onBack }) {
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setError('');
    try {
      await onAsk(note.trim());
      setNote('');
    } catch (err) {
      setError(err.message);
    }
  };
  return html`<form class="change-it" onSubmit=${submit}>
    <label class="label" for="change-it">Not quite right? Tell Claude what to change</label>
    <div class="change-row">
      <input
        id="change-it"
        type="text"
        maxlength="1000"
        placeholder="e.g. Fewer steps, and leave the garden ones alone"
        value=${note}
        disabled=${busy}
        onInput=${(e) => setNote(e.target.value)}
      />
      <button class="ai-button" disabled=${busy || !note.trim()}>
        <${Icon} name="claude" size=${14} />${busy ? 'Claude is thinking…' : 'Change it'}
      </button>
    </div>
    ${error && html`<p class="error" role="alert">${error}</p>`}
    ${onBack && !busy && html`<button type="button" class="link" onClick=${onBack}>Back to the previous suggestion</button>`}
  </form>`;
}

function SubtaskDrafts({ items, setItems, title = 'Sub-tasks to add' }) {
  const update = (i, value) => setItems(items.map((s, j) => (j === i ? { ...s, title: value } : s)));
  const add = () => {
    const key = nextKey();
    setItems([...items, { key, title: '' }]);
    focusRow(key);
  };
  return html`<div class="subtask-drafts">
    ${items.length > 0 && html`<span class="drafts-label">${title}</span>`}
    ${items.length > 0 &&
    html`<ul>
      ${items.map(
        (s, i) => html`<li key=${s.key}>
          <${TitleBox}
            class="step-box"
            value=${s.title}
            data-key=${s.key}
            aria-label="Sub-task"
            placeholder="Sub-task"
            onValue=${(value) => update(i, value)}
          />
          <button
            type="button"
            class="icon"
            aria-label=${`Remove ${s.title || 'this sub-task'}`}
            onClick=${() => setItems(items.filter((_, j) => j !== i))}
          >
            <${Icon} name="close" size=${16} />
          </button>
        </li>`,
      )}
    </ul>`}
    <button type="button" class="link draft-add" onClick=${add}><${Icon} name="plus" size=${14} />Add a sub-task</button>
  </div>`;
}

/** Grows a one-line text box to fit, so long titles wrap instead of being cut off. */
const fitHeight = (el) => {
  // Not laid out yet (still being built, or hidden): measuring now would give 0.
  if (!el.isConnected || el.getClientRects().length === 0) return;
  el.style.height = 'auto';
  // scrollHeight leaves out the border, which the box's height includes.
  el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
};
/** A task title that wraps onto more lines as needed, but stays one line of text (Enter does nothing). */
function TitleBox({ value, onValue, class: className = 'tidy-title', ...rest }) {
  const ref = useRef(null);
  // Refit whenever the text changes, however it changed (typing, Undo, Claude filling it in).
  useEffect(() => {
    const el = ref.current;
    if (el) requestAnimationFrame(() => fitHeight(el));
  }, [value]);
  return html`<textarea
    rows="1"
    class=${className}
    ref=${ref}
    value=${value}
    onKeyDown=${(e) => e.key === 'Enter' && e.preventDefault()}
    onInput=${(e) => {
      fitHeight(e.target);
      onValue(e.target.value.replace(/\s*\n\s*/g, ' '));
    }}
    ...${rest}
  ></textarea>`;
}

const filledTitles = (items) => items.map((s) => s.title.trim()).filter(Boolean);

function TaskSheet({ taskId, knownTask, ctx, onClose }) {
  const [task, setTask] = useState(knownTask ?? null);
  const [subtasks, setSubtasks] = useState(knownTask?.subtasks ?? []);
  const [form, setForm] = useState(null);
  const [newSub, setNewSub] = useState('');
  const [planning, setPlanning] = useState(false);
  const [snoozing, setSnoozing] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const { data } = await api('GET', `/api/tasks/${taskId}`);
      setTask(data);
      setForm({
        title: data.title,
        notes: data.notes,
        dueDate: data.dueDate ?? '',
        projectId: data.projectId === null ? '' : String(data.projectId),
        waitingOn: data.waitingOn ?? '',
        repeat: data.repeat ?? '',
      });
      if (data.parentId === null) {
        const subs = await api('GET', `/api/tasks?parentId=${data.id}&status=open,deferred,done`);
        setSubtasks(subs.data);
      } else setSubtasks([]);
    } catch (err) {
      setTask({ error: err.message });
    }
  }, [taskId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  if (!task || !form) return html`<${Sheet} title="Task" onClose=${onClose}><p class="loading">Loading…</p></${Sheet}>`;
  if (task.error) return html`<${Sheet} title="Task" onClose=${onClose}><p class="error">${task.error}</p></${Sheet}>`;

  const parent = task.parentId !== null;
  const dirty =
    form.title !== task.title ||
    form.notes !== task.notes ||
    form.dueDate !== (task.dueDate ?? '') ||
    form.projectId !== (task.projectId === null ? '' : String(task.projectId)) ||
    form.waitingOn !== (task.waitingOn ?? '') ||
    form.repeat !== (task.repeat ?? '');

  const save = async (e) => {
    e.preventDefault();
    const patch = {};
    if (form.title !== task.title) patch.title = form.title;
    if (form.notes !== task.notes) patch.notes = form.notes;
    if (form.dueDate !== (task.dueDate ?? '')) patch.dueDate = form.dueDate || null;
    const projectId = form.projectId === '' ? null : Number(form.projectId);
    if (projectId !== task.projectId) patch.projectId = projectId;
    if (form.waitingOn !== (task.waitingOn ?? '')) patch.waitingOn = form.waitingOn.trim();
    if (form.repeat !== (task.repeat ?? '')) patch.repeat = form.repeat || null;
    const saved = await ctx.act('PATCH', `/api/tasks/${task.id}`, patch, 'Saved');
    if (saved) onClose();
  };

  const setStatus = async (status, message) => {
    const saved = await ctx.act('PATCH', `/api/tasks/${task.id}`, { status }, message);
    if (saved) onClose();
  };

  /** until: a date, or null for "until I bring it back". */
  const snooze = async (until, waitingOn) => {
    const body = { status: 'deferred', deferUntil: until };
    if (waitingOn !== (task.waitingOn ?? '')) body.waitingOn = waitingOn;
    const label = until ? `Snoozed until ${shortDate(until)}` : 'Snoozed';
    const saved = await ctx.act('PATCH', `/api/tasks/${task.id}`, body, label);
    if (saved) onClose();
  };

  const togglePriority = async () => {
    const prioritised = task.priority == null;
    const saved = await ctx.act(
      'PATCH',
      `/api/tasks/${task.id}`,
      { prioritised },
      prioritised ? `Prioritised: ${task.title}` : 'Priority removed',
    );
    if (saved) setTask({ ...task, priority: saved.priority ?? null });
  };

  const addSub = async (e) => {
    e.preventDefault();
    const created = await ctx.act('POST', '/api/tasks', { title: newSub, parentId: task.id }, 'Sub-task added');
    if (created) {
      setNewSub('');
      refresh();
    }
  };

  const field = (name) => ({
    value: form[name],
    onInput: (e) => setForm({ ...form, [name]: e.target.value }),
  });

  const where = ctx.allProjects.find((p) => p.id === task.projectId)?.name ?? 'Inbox';
  const subsDone = subtasks.filter((s) => s.status === 'done').length;
  const links = linksIn(form.notes);

  if (planning) {
    return html`<${Sheet} title=${`Plan · ${task.title}`} onClose=${onClose}>
      <${PlanFlow}
        target=${{ kind: 'task', id: task.id, name: task.title }}
        act=${ctx.act}
        onDone=${() => {
          setPlanning(false);
          refresh();
        }}
        onCancel=${() => setPlanning(false)}
      />
    </${Sheet}>`;
  }

  if (snoozing) {
    return html`<${Sheet} title=${`Snooze · ${task.title}`} onClose=${onClose}>
      <${SnoozeForm} task=${task} onSnooze=${snooze} onCancel=${() => setSnoozing(false)} />
    </${Sheet}>`;
  }

  return html`<${Sheet} title=${`${parent ? 'Sub-task' : 'Task'} · ${where}`} onClose=${onClose}>
    ${ctx.ai &&
    !parent &&
    html`<div class="ai-actions">
      <${AiButton} disabled=${dirty} onClick=${() => setPlanning(true)}>Plan</${AiButton}>
    </div>`}
    <form class="task-form" onSubmit=${save}>
      <label>Title <input type="text" class="title-input" required ...${field('title')} /></label>
      <label>Notes <textarea rows="3" ...${field('notes')}></textarea></label>
      ${links.length > 0 &&
      html`<ul class="note-links" aria-label="Links in the notes">
        ${links.map(
          (url) => html`<li>
            <a href=${url} target="_blank" rel="noopener noreferrer"><${Icon} name="link" size=${14} />${linkName(url)}</a>
          </li>`,
        )}
      </ul>`}
      <div class="two">
        <label>Due <input type="date" ...${field('dueDate')} /></label>
        <label
          >Project
          <select ...${field('projectId')}>
            <option value="">Inbox</option>
            ${ctx.allProjects
              .filter((p) => p.status !== 'archived' || String(p.id) === form.projectId)
              .map((p) => html`<option value=${String(p.id)}>${p.name}</option>`)}
          </select>
        </label>
      </div>
      <div class="two">
        <label
          >Waiting on
          <input type="text" placeholder="Who or what" maxlength="200" ...${field('waitingOn')} />
        </label>
        ${!parent &&
        html`<label
          >Repeats
          <select ...${field('repeat')}>
            <option value="">Never</option>
            ${Object.entries(REPEAT_LABELS).map(([v, label]) => html`<option value=${v}>${label}</option>`)}
          </select>
        </label>`}
      </div>
      ${form.repeat && html`<p class="hint">When it's done, the next one is added, due ${REPEAT_LABELS[form.repeat].toLowerCase().replace('every ', '')} after this one.</p>`}
      ${parent && html`<p class="hint">Moving a sub-task to another project takes it out of its parent task.</p>`}
      <div class="actions">
        <span class="meta">${dirty ? 'Unsaved changes' : ''}</span>
        <button class="primary" disabled=${!dirty || !form.title.trim()}>Save</button>
      </div>
    </form>

    <div class="status-actions">
      ${task.status === 'open'
        ? html`
            <button class="done" onClick=${() => setStatus('done', task.repeat ? `Done: ${task.title} · next one added` : `Done: ${task.title}`)}>
              <${Icon} name="tick" size=${16} />Done
            </button>
            <button disabled=${dirty} onClick=${() => setSnoozing(true)}><${Icon} name="snooze" size=${15} />Snooze</button>
            <button class="danger" onClick=${() => setStatus('dropped', 'Dropped')}>Drop</button>
          `
        : task.status === 'deferred'
        ? html`<span class="badge snoozed">${task.deferUntil ? `Until ${shortDate(task.deferUntil)}` : 'Snoozed'}</span>
            <button disabled=${dirty} onClick=${() => setSnoozing(true)}>Change</button>
            <button onClick=${() => setStatus('open', 'Back on the list')}>Wake now</button>`
        : html`<span class="badge">${task.status}</span>
            <button onClick=${() => setStatus('open', 'Reopened')}>Reopen</button>`}
    </div>
    ${(task.status === 'open' || task.status === 'deferred') &&
    html`<button
      class=${`priority-toggle ${task.priority != null ? 'on' : ''}`}
      aria-pressed=${task.priority != null ? 'true' : 'false'}
      onClick=${togglePriority}
    >
      <${Icon} name="flag" size=${16} />
      ${task.priority != null
        ? html`<span>Prioritised<small>Top of Clarity · tap to remove</small></span>`
        : html`<span>Prioritise this<small>Puts it at the top of Clarity; its place in Tasks stays the same</small></span>`}
    </button>`}

    ${!parent &&
    html`<div class="subtask-editor">
      <h3>Sub-tasks ${subtasks.length > 0 && html`<span>${subsDone}/${subtasks.length}</span>`}</h3>
      <ul class="tasks">
        ${subtasks.map(
          (s) => html`<li class=${`task ${s.status}`}>
            <div class="task-row">
              <${Check} task=${s} act=${async (...args) => {
                await ctx.act(...args);
                refresh();
              }} />
              <button class="title" onClick=${() => ctx.setOpenTaskId(s.id)}><span class="title-text">${s.title}</span></button>
            </div>
          </li>`,
        )}
      </ul>
      <form class="inline-form" onSubmit=${addSub}>
        <input
          type="text"
          placeholder="Add a sub-task"
          aria-label="New sub-task"
          value=${newSub}
          onInput=${(e) => setNewSub(e.target.value)}
        />
        <button disabled=${!newSub.trim()}>Add</button>
      </form>
    </div>`}
    ${parent &&
    html`<button class="link" onClick=${() => ctx.setOpenTaskId(task.parentId)}>← Back to parent task</button>`}

    <p class="meta">
      Added ${timeFormat.format(new Date(task.createdAt))} · changed ${timeFormat.format(new Date(task.updatedAt))}
    </p>
  </${Sheet}>`;
}

/**
 * Snooze: the task leaves your lists until a day (or until you bring it back),
 * optionally noting who or what it's waiting on. On the day it comes back by
 * itself, and the morning reminder says so.
 */
function SnoozeForm({ task, onSnooze, onCancel }) {
  const today = todayIso();
  const [until, setUntil] = useState(task.deferUntil ?? '');
  const [waitingOn, setWaitingOn] = useState(task.waitingOn ?? '');
  const nextMonday = addDays(today, ((8 - new Date(`${today}T12:00:00`).getDay()) % 7) || 7);
  const choices = [
    ['Tomorrow', addDays(today, 1)],
    ['Next week', nextMonday],
    ['In 2 weeks', addDays(today, 14)],
    ['Next month', addDays(today, 30)],
  ];
  const submit = (e) => {
    e.preventDefault();
    onSnooze(until || null, waitingOn.trim());
  };
  return html`<form class="stack snooze" onSubmit=${submit}>
    <p class="hint">
      It leaves Clarity and fades in your lists until then, then comes back by itself, so you can forget about it till it
      matters.
    </p>
    <div class="chips">
      ${choices.map(
        ([label, date]) => html`<button
          type="button"
          class=${until === date ? 'chip on' : 'chip'}
          aria-pressed=${until === date}
          onClick=${() => setUntil(date)}
        >
          ${label}<small>${shortDate(date)}</small>
        </button>`,
      )}
      <button type="button" class=${until === '' ? 'chip on' : 'chip'} aria-pressed=${until === ''} onClick=${() => setUntil('')}>
        Someday<small>until I wake it</small>
      </button>
    </div>
    <label>Or pick a day <input type="date" min=${addDays(today, 1)} value=${until} onInput=${(e) => setUntil(e.target.value)} /></label>
    <label
      >Waiting on (optional)
      <input type="text" maxlength="200" placeholder="e.g. Sarah, the PCB order" value=${waitingOn} onInput=${(e) => setWaitingOn(e.target.value)} />
    </label>
    <div class="row">
      <button class="primary"><${Icon} name="snooze" size=${15} />${until ? `Snooze until ${shortDate(until)}` : 'Snooze'}</button>
      <button type="button" onClick=${onCancel}>Cancel</button>
    </div>
  </form>`;
}

function ProjectSheet({ project, act, ai, startPlanning, onClose }) {
  const [name, setName] = useState(project?.name ?? '');
  const [target, setTarget] = useState(project?.targetDate ?? '');
  const [planning, setPlanning] = useState(!!startPlanning && ai);
  if (!project) return null;
  const patch = async (body, message) => {
    const saved = await act('PATCH', `/api/projects/${project.id}`, body, message);
    if (saved) onClose();
  };
  const dirty = name.trim() !== project.name || target !== (project.targetDate ?? '');
  const save = (e) => {
    e.preventDefault();
    const body = {};
    if (name.trim() !== project.name) body.name = name.trim();
    if (target !== (project.targetDate ?? '')) body.targetDate = target || null;
    patch(body, 'Saved');
  };

  if (planning) {
    return html`<${Sheet} title=${`Plan · ${project.name}`} onClose=${onClose}>
      <${PlanFlow}
        target=${{ kind: 'project', id: project.id, name: project.name, targetDate: project.targetDate }}
        act=${act}
        onDone=${onClose}
        onCancel=${startPlanning ? onClose : () => setPlanning(false)}
      />
    </${Sheet}>`;
  }

  return html`<${Sheet} title="Project" onClose=${onClose}>
    ${ai &&
    project.status !== 'archived' &&
    html`<div class="ai-actions">
      <${AiButton} disabled=${dirty} onClick=${() => setPlanning(true)}>Plan</${AiButton}>
    </div>`}
    <form class="task-form" onSubmit=${save}>
      <label>Name <input type="text" required value=${name} onInput=${(e) => setName(e.target.value)} /></label>
      <label
        >Event or target date (optional)
        <input type="date" value=${target} onInput=${(e) => setTarget(e.target.value)} />
      </label>
      <p class="hint">A date the whole project works towards, like an event or a launch. It shows with a countdown, and Claude plans back from it.</p>
      <div class="actions">
        <span class="meta">${dirty ? 'Unsaved changes' : ''}</span>
        <button class="primary" disabled=${!dirty || !name.trim()}>Save</button>
      </div>
    </form>
    <div class="status-actions">
      ${project.status !== 'active' && html`<button onClick=${() => patch({ status: 'active' }, 'Reactivated')}>Make active</button>`}
      ${project.status !== 'deferred' && html`<button onClick=${() => patch({ status: 'deferred' }, 'Project deferred')}>Defer</button>`}
      ${project.status !== 'archived' &&
      html`<button class="danger" onClick=${() => patch({ status: 'archived' }, 'Project archived')}>Archive</button>`}
    </div>
    <p class="hint">
      Deferred projects sit at the bottom, folded away. Archived projects are hidden unless you show done tasks.
    </p>
  </${Sheet}>`;
}

/**
 * Plan, the one way in to Claude's help with a project or task.
 * With a goal: Claude's questions if it has any (each can be skipped), then a
 * plan that adds what's missing (for a project, new tasks with steps; for a
 * task, its steps) and reworks what's there to fit. With no goal: a tidy-up of
 * what's there. Either way an editable preview; nothing changes until "Apply".
 */
function PlanFlow({ target, act, onDone, onCancel }) {
  const [stage, setStage] = useState('goal'); // goal → asking → questions → planning → preview
  const [goal, setGoal] = useState('');
  const [questions, setQuestions] = useState([]);
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const forProject = target.kind === 'project';
  const base = forProject ? { projectId: target.id } : { taskId: target.id };

  const makePlan = async (answers) => {
    setStage('planning');
    setError('');
    try {
      const { data } = await api('POST', '/api/ai/plan', { ...base, goal, answers, today: todayIso() });
      setPlan(toReview(data));
      setStage('preview');
    } catch (err) {
      setError(err.message);
      setStage(answers.length ? 'questions' : 'goal');
    }
  };

  /** No goal: tidy what's there instead of planning more. */
  const tidy = async () => {
    setStage('planning');
    setError('');
    try {
      const { data } = await api('POST', '/api/ai/tidy', { ...base, today: todayIso() });
      setPlan(toReview(data));
      setStage('preview');
    } catch (err) {
      setError(err.message);
      setStage('goal');
    }
  };

  const askQuestions = async (e) => {
    e.preventDefault();
    if (!goal.trim()) return tidy();
    setStage('asking');
    setError('');
    try {
      const { data } = await api('POST', '/api/ai/plan/questions', { ...base, goal, today: todayIso() });
      if (data.questions.length === 0) return makePlan([]);
      setQuestions(data.questions.map((q) => ({ ...q, answer: '' })));
      setStage('questions');
    } catch (err) {
      setError(err.message);
      setStage('goal');
    }
  };

  const answers = () => questions.map((q) => ({ question: q.question, answer: q.answer }));
  const setAnswer = (i, answer) => setQuestions(questions.map((q, j) => (j === i ? { ...q, answer } : q)));
  const thinking = (text) => html`<p class="status thinking"><span class="pulse" aria-hidden="true"></span>${text}</p>`;
  const errorLine = error && html`<p class="error" role="alert">${error}</p>`;

  if (stage === 'asking') return thinking('Claude is working out what to ask…');
  if (stage === 'planning') return thinking('Claude is making a plan…');

  if (stage === 'goal') {
    return html`<form class="stack plan" onSubmit=${askQuestions}>
      <label class="label" for="plan-goal">What do you want to get done? (optional)</label>
      <textarea
        id="plan-goal"
        rows="3"
        autofocus
        placeholder=${forProject ? 'e.g. Get the boards ready for a production run by March' : 'e.g. What done looks like, or what’s already sorted'}
        value=${goal}
        onInput=${(e) => setGoal(e.target.value)}
      ></textarea>
      <p class="hint">
        With a goal, Claude ${forProject ? 'plans the tasks and steps to get there' : 'plans the steps'}, asking a few
        questions first if it needs to${target.targetDate ? `, and works back from ${shortDate(target.targetDate)}` : ''}.
        Leave it blank and Claude tidies what's there instead: clearer names, duplicates merged, old tasks cleared out.
        You'll see every change, and can edit it, before anything happens.
      </p>
      ${errorLine}
      <div class="row">
        <button class="ai-button"><${Icon} name="claude" size=${14} />${goal.trim() ? 'Next' : 'Tidy what’s there'}</button>
        <button type="button" onClick=${onCancel}>Cancel</button>
      </div>
    </form>`;
  }

  if (stage === 'questions') {
    return html`<form
      class="stack plan"
      onSubmit=${(e) => {
        e.preventDefault();
        makePlan(answers());
      }}
    >
      <div class="ai-banner">
        <span class="read-by claude"><${Icon} name="claude" size=${11} />A few questions</span>
        <span class="hint">Answer what you can. Any you leave blank are skipped.</span>
      </div>
      ${questions.map(
        (q, i) => html`<div class="plan-question">
          <label class="question" for=${`plan-q${i}`}>${q.question}</label>
          ${q.choices.length > 0 &&
          html`<div class="chips">
            ${q.choices.map(
              (choice) => html`<button
                type="button"
                class=${q.answer === choice ? 'chip on' : 'chip'}
                aria-pressed=${q.answer === choice}
                onClick=${() => setAnswer(i, q.answer === choice ? '' : choice)}
              >
                ${choice}
              </button>`,
            )}
          </div>`}
          <input
            id=${`plan-q${i}`}
            type="text"
            placeholder=${q.choices.length ? 'Or type your own answer' : 'Your answer'}
            value=${q.choices.includes(q.answer) ? '' : q.answer}
            onInput=${(e) => setAnswer(i, e.target.value)}
          />
        </div>`,
      )}
      ${errorLine}
      <div class="row">
        <button class="primary">Make the plan</button>
        <button type="button" onClick=${() => makePlan([])}>Skip questions</button>
      </div>
    </form>`;
  }

  // The plan, to change before anything is added.
  return html`<${ProposalReview}
    review=${plan}
    setReview=${setPlan}
    target=${target}
    act=${act}
    done=${goal.trim() ? 'Planned' : 'Tidied'}
    onDone=${onDone}
    onDiscard=${onCancel}
    context=${{ goal, answers: answers().filter((a) => a.answer.trim()) }}
    extraButton=${questions.length > 0 && html`<button onClick=${() => setStage('questions')}>Back to questions</button>`}
  />`;
}

/** A proposal from the server, ready to edit: every row gets a key. */
function toReview(data) {
  return {
    summary: data.summary,
    tasks: data.tasks.map((t) => ({ ...t, key: nextKey(), subtasks: t.subtasks.map((st) => ({ ...st, key: nextKey() })) })),
    removals: data.removals.map((r) => ({ ...r, key: nextKey() })),
  };
}

/**
 * Claude's proposed changes, from Tidy or Plan: tasks that change or are new,
 * and tasks to remove. Every change is labelled and can be edited or undone
 * here; tasks not shown stay as they are. Nothing changes until "Apply".
 */
function ProposalReview({ review, setReview, target, act, done, onDone, onDiscard, extraButton, context }) {
  const [busy, setBusy] = useState(false);
  const [revising, setRevising] = useState(false);
  const [earlier, setEarlier] = useState([]);
  const edit = (fn) =>
    setReview((r) => {
      const next = structuredClone(r);
      fn(next);
      return next;
    });

  const badges = (item, parentId) => {
    if (!item.before) return [html`<span class="badge new">New</span>`];
    const out = [];
    if (parentId !== undefined && item.before.parentId !== parentId) {
      out.push(html`<span class="badge moved">${item.before.parentId === null ? 'Now a step here' : 'Moved here'}</span>`);
    }
    if (parentId === undefined && item.before.parentId !== null) out.push(html`<span class="badge moved">Now its own task</span>`);
    if (item.title.trim() !== item.before.title) out.push(html`<span class="badge changed">Renamed</span>`);
    if (item.notes != null && item.notes.trim() !== item.before.notes.trim()) {
      out.push(html`<span class="badge changed">${item.before.notes.trim() ? 'New description' : 'Described'}</span>`);
    }
    if (item.dueDate && item.dueDate !== item.before.dueDate) out.push(html`<span class="badge changed">New due date</span>`);
    return out;
  };
  const was = (item) =>
    item.before && item.title.trim() !== item.before.title && html`<p class="was">was “${item.before.title}”</p>`;

  const tasks = review.tasks
    .filter((t) => t.title.trim())
    .map((t) => ({
      id: t.id,
      title: t.title.trim(),
      notes: t.notes === null ? null : t.notes.trim(),
      dueDate: t.dueDate || null,
      subtasks: t.subtasks.filter((st) => st.title.trim()).map((st) => ({ id: st.id, title: st.title.trim() })),
    }));
  const removals = review.removals.map((r) => ({ id: r.id, as: r.as }));
  const changes =
    review.tasks.reduce(
      (n, t) => n + (badges(t).length > 0 ? 1 : 0) + t.subtasks.filter((st) => badges(st, t.id ?? 'new').length > 0).length,
      0,
    ) + review.removals.length;

  const targetKey = target.kind === 'project' ? 'projectId' : 'taskId';
  const apply = async () => {
    setBusy(true);
    const ok = await act('POST', '/api/ai/apply', { [targetKey]: target.id, tasks, removals }, `${done} ${target.name}`);
    setBusy(false);
    if (ok) onDone();
  };

  const removalLabel = (r) =>
    r.as === 'done' ? 'Mark done' : r.mergedIntoTitle ? `Merge into “${r.mergedIntoTitle}”` : 'Drop';

  /** Claude revises the suggestion as it stands now, edits and all. */
  const revise = async (note) => {
    setRevising(true);
    try {
      const current = {
        summary: review.summary,
        tasks,
        removals: review.removals.map((r) => ({ id: r.id, as: r.as, mergedInto: r.mergedInto ?? null, reason: r.reason ?? '' })),
      };
      const { data } = await api('POST', '/api/ai/revise', { [targetKey]: target.id, ...context, current, note, today: todayIso() });
      setEarlier((e) => [...e, review]);
      setReview(toReview(data));
    } finally {
      setRevising(false);
    }
  };
  const back = () => {
    setReview(earlier.at(-1));
    setEarlier((e) => e.slice(0, -1));
  };

  return html`<div class="stack proposal">
    <div class="ai-banner">
      <span class="read-by claude"><${Icon} name="claude" size=${11} />Claude's suggestion</span>
      <span class="hint">${review.summary}</span>
    </div>
    ${changes === 0 && review.tasks.length === 0
      ? html`<p class="hint">Claude doesn't suggest any changes here.</p>`
      : html`<p class="hint">
          Change anything. × leaves a task as it is (or drops a new one), and tasks not shown stay as they are. Nothing
          changes until you apply it, and one Undo takes it all back.
        </p>`}
    ${review.tasks.length > 0 &&
    html`<ol class="tidy-tasks">
      ${review.tasks.map(
        (t, i) => html`<li key=${t.key} class=${t.before ? '' : 'is-new'}>
          <div class="tidy-row">
            <${TitleBox}
              value=${t.title}
              data-key=${t.key}
              aria-label="Task"
              placeholder="Task"
              onValue=${(value) => edit((r) => (r.tasks[i].title = value))}
            />
            <button
              type="button"
              class="icon"
              aria-label=${t.before ? `Leave ${t.before.title} as it is` : `Drop ${t.title || 'this task'}`}
              title=${t.before ? 'Leave as it is' : 'Drop'}
              onClick=${() => edit((r) => r.tasks.splice(i, 1))}
            >
              <${Icon} name="close" size=${16} />
            </button>
          </div>
          <div class="tidy-badges">${badges(t)}</div>
          ${was(t)}
          ${t.dueDate &&
          html`<label class="tidy-due"
            >Due
            <input type="date" value=${t.dueDate} onInput=${(e) => edit((r) => (r.tasks[i].dueDate = e.target.value || null))}
          /></label>`}
          ${t.notes !== null &&
          html`<textarea
            rows="2"
            class="tidy-notes"
            aria-label="Description"
            value=${t.notes}
            onInput=${(e) => edit((r) => (r.tasks[i].notes = e.target.value))}
          ></textarea>`}
          ${t.subtasks.length > 0 &&
          html`<ul class="tidy-subtasks">
            ${t.subtasks.map(
              (st, si) => html`<li key=${st.key}>
                <div class="tidy-row">
                  <${TitleBox}
                    class="step-box"
                    value=${st.title}
                    aria-label="Sub-task"
                    onValue=${(value) => edit((r) => (r.tasks[i].subtasks[si].title = value))}
                  />
                  <button
                    type="button"
                    class="icon"
                    aria-label=${st.before ? `Leave ${st.before.title} as it is` : `Drop ${st.title}`}
                    onClick=${() => edit((r) => r.tasks[i].subtasks.splice(si, 1))}
                  >
                    <${Icon} name="close" size=${16} />
                  </button>
                </div>
                <div class="tidy-badges">${badges(st, t.id ?? 'new')}</div>
                ${was(st)}
              </li>`,
            )}
          </ul>`}
          <button
            type="button"
            class="link draft-add"
            onClick=${() => {
              const key = nextKey();
              edit((r) => r.tasks[i].subtasks.push({ key, id: null, title: '', before: null }));
              focusRow(key);
            }}
          >
            <${Icon} name="plus" size=${14} />Add a step
          </button>
        </li>`,
      )}
    </ol>`}
    ${review.removals.length > 0 &&
    html`<div class="removals">
      <h3>To remove</h3>
      <ul>
        ${review.removals.map(
          (r, i) => html`<li key=${r.key}>
            <div class="removal-head">
              <span class="removal-title">${r.before.title}</span>
              <span class=${`badge ${r.as === 'done' ? 'done-badge' : 'drop'}`}>${removalLabel(r)}</span>
            </div>
            <p class="hint">
              ${r.reason}${r.before.subtasks > 0 ? ` Its ${r.before.subtasks} ${r.before.subtasks === 1 ? 'step goes' : 'steps go'} too.` : ''}
            </p>
            <button type="button" class="link" onClick=${() => edit((x) => x.removals.splice(i, 1))}>Keep it</button>
          </li>`,
        )}
      </ul>
    </div>`}
    <${ChangeIt} busy=${revising} onAsk=${revise} onBack=${earlier.length > 0 ? back : null} />
    <div class="row">
      <button class="primary" disabled=${busy || revising || changes === 0} onClick=${apply}>
        ${busy ? 'Applying…' : `Apply ${changes} ${changes === 1 ? 'change' : 'changes'}`}
      </button>
      ${extraButton}
      <button disabled=${busy || revising} onClick=${onDiscard}>Discard</button>
    </div>
  </div>`;
}

// ---- Clarity: just what needs you this week -----------------------------------------

/** How far ahead Clarity looks for due dates, and how many tasks it shows from the top of each list (the next one). */
const CLARITY_DAYS = 7;
const CLARITY_TOP = 1;

/**
 * Only what needs attention over the next week: the priorities first, then the
 * next task in each active list and anything due within a week (a task, one of its
 * steps, or a snoozed task that wouldn't wake in time: a date beats "not now"). The rest of each list
 * fades out under glass, so it's clearly there without being in the way;
 * "more" opens the list in Tasks.
 */
function Clarity({ board, ctx, onJump }) {
  const horizon = addDays(todayIso(), CLARITY_DAYS);
  const dueSoon = (t) => t.dueDate && t.dueDate <= horizon;
  // Steps due soon show under their task; prioritised ones are in Priorities already.
  const stepsDue = (t) => (t.subtasks ?? []).filter((s) => s.status === 'open' && s.priority == null && dueSoon(s));
  const allLists = [
    { key: 'inbox', name: 'Inbox', tasks: board.inbox, inbox: true },
    ...board.projects
      .filter((p) => p.status === 'active')
      .map((p) => ({ key: String(p.id), name: p.name, tasks: p.tasks, targetDate: p.targetDate })),
  ];
  // Prioritised tasks (and steps) come out of their lists and go first, in priority order:
  // even from a deferred project, since marking it a priority says it matters now.
  const deferredLists = board.projects
    .filter((p) => p.status === 'deferred')
    .map((p) => ({ key: String(p.id), name: `${p.name} (deferred)`, tasks: p.tasks }));
  const priorities = [...allLists, ...deferredLists]
    .flatMap((l) =>
      l.tasks.flatMap((t) => [
        { t, where: l.name },
        ...(t.status === 'open' ? (t.subtasks ?? []).map((s) => ({ t: s, where: `${l.name} · ${t.title}` })) : []),
      ]),
    )
    .filter(({ t }) => t.status === 'open' && t.priority != null)
    .sort((a, b) => a.t.priority - b.t.priority);
  const lists = allLists.map((l) => {
    const open = l.tasks.filter((t) => t.status === 'open' && t.priority == null);
    const due = (t) => dueSoon(t) || stepsDue(t).length > 0;
    // The Inbox is unsorted, so only what's due counts there.
    const shown = [
      ...open.filter((t, i) => due(t) || (!l.inbox && i < CLARITY_TOP)),
      // A snoozed task shows only if it wouldn't wake before it's due.
      ...l.tasks.filter(
        (t) => t.status === 'deferred' && t.priority == null && due(t) && !(t.deferUntil && t.dueDate && t.deferUntil <= t.dueDate),
      ),
    ];
    const count = l.tasks.filter((t) => t.status === 'open').length;
    return { ...l, shown, rest: open.filter((t) => !shown.includes(t)), count };
  });
  const cards = lists.filter((l) => l.shown.length > 0);
  const inbox = lists[0];
  // In Clarity a task's steps stay folded away (open it to see them), except those due soon.
  const row = (t, inboxCard) => html`<${TaskRow} key=${t.id} task=${{ ...t, subtasks: stepsDue(t) }} ctx=${ctx} inbox=${inboxCard} />`;

  return html`
    <div class="view-head">
      <div>
        <h2 class="view-title">Clarity</h2>
        <p class="hint">
          Your priorities, the next task in each list, and anything due by ${shortDate(horizon)}. Everything else is still
          in Tasks.
        </p>
      </div>
      ${ctx.ai &&
      // Phones only: on wide screens the sidebar has this button.
      html`<button class="ai-button narrow-only" onClick=${ctx.openPrioritise}><${Icon} name="claude" size=${14} />Prioritise</button>`}
    </div>
    ${inbox.rest.length > 0 &&
    inbox.shown.length === 0 &&
    html`<button class="inbox-nudge" onClick=${() => onJump('inbox')}>
      <span class="list-mark" aria-hidden="true"></span>${inbox.rest.length} in the Inbox to sort
    </button>`}
    ${priorities.length > 0 &&
    html`<section class="priority-card" aria-labelledby="priority-title">
      <div class="clarity-head">
        <h3 id="priority-title"><${Icon} name="flag" size=${18} />Priorities</h3>
        <span class="count">${priorities.length}</span>
      </div>
      <ul class="tasks">
        ${priorities.map(
          ({ t, where }) => html`<${TaskRow} key=${t.id} task=${{ ...t, subtasks: [] }} ctx=${ctx} where=${where} />`,
        )}
      </ul>
    </section>`}
    ${cards.length === 0
      ? priorities.length === 0 && html`<p class="empty-view">Nothing needs you this week.</p>`
      : html`<div class="clarity-grid">
          ${cards.map(
            (l) => html`<section key=${l.key} class=${`clarity-card ${l.inbox ? 'inbox' : ''}`}>
              <div class="clarity-head">
                <button class="clarity-name" onClick=${() => onJump(l.key)}>
                  <h3>${l.name}</h3>
                </button>
                <span class="count">${l.count}</span>
                <button class="icon" aria-label=${`Add a task to ${l.name}`} onClick=${() => ctx.openNewTask(l.inbox ? null : Number(l.key))}>
                  <${Icon} name="plus" />
                </button>
              </div>
              ${l.targetDate && html`<div class="clarity-sub"><${TargetBadge} date=${l.targetDate} /></div>`}
              <ul class="tasks">
                ${l.shown.map((t) => row(t, l.inbox))}
              </ul>
              ${l.rest.length > 0 &&
              html`<div class="peek">
                <ul class="tasks" aria-hidden="true" inert>
                  ${l.rest.slice(0, 2).map((t) => row(t, false))}
                </ul>
                <div class="peek-glass" aria-hidden="true"></div>
                <button class="more-pill" onClick=${() => onJump(l.key)}>
                  ${l.rest.length} more in ${l.name}
                </button>
              </div>`}
            </section>`,
          )}
        </div>`}
  `;
}

// ---- Search ---------------------------------------------------------------------------

/** Every task (done ones too) whose title, notes or "waiting on" match, grouped by where it lives. */
function Search({ ctx, board }) {
  const [q, setQ] = usePersistentState('laterbase.search', '');
  const [results, setResults] = useState(null);
  const [error, setError] = useState('');
  const term = q.trim();
  useEffect(() => {
    if (!term) return setResults(null);
    const timer = setTimeout(async () => {
      try {
        const { data } = await api('GET', `/api/tasks?q=${encodeURIComponent(term)}&status=open,deferred,done&limit=200`);
        setResults(data);
        setError('');
      } catch (err) {
        setError(err.message);
      }
    }, 200);
    return () => clearTimeout(timer);
    // board changes after every change (a tick, an edit), so the results stay current.
  }, [term, board]);
  const project = (id) => ctx.allProjects.find((p) => p.id === id);
  // A step's parent: from the results, else from the board.
  const onBoard = board ? [...board.inbox, ...board.projects.flatMap((p) => p.tasks)] : [];
  const titleOf = (id) => results?.find((t) => t.id === id)?.title ?? onBoard.find((t) => t.id === id)?.title;
  const input = useRef(null);
  useEffect(() => input.current?.focus(), []);
  const where = (t) =>
    [project(t.projectId)?.name ?? 'Inbox', t.parentId !== null ? (titleOf(t.parentId) ?? 'a task') : null].filter(Boolean).join(' · ');
  const open = results?.filter((t) => t.status !== 'done') ?? [];
  const done = results?.filter((t) => t.status === 'done') ?? [];
  return html`<main class="board search-view">
    <div class="view-head">
      <div>
        <h2 class="view-title">Search</h2>
        <p class="hint">Titles, notes and who things are waiting on, across every list, done tasks included.</p>
      </div>
    </div>
    <label class="search-box">
      <${Icon} name="search" />
      <input
        type="search"
        aria-label="Search tasks"
        placeholder="e.g. connector, Sarah, invoice"
        ref=${input}
        value=${q}
        onInput=${(e) => setQ(e.target.value)}
      />
    </label>
    ${error && html`<p class="error" role="alert">${error}</p>`}
    ${results &&
    (results.length === 0
      ? html`<p class="empty-view">Nothing matches “${term}”.</p>`
      : html`${open.length > 0 &&
          html`<ul class="tasks">
            ${open.map((t) => html`<${TaskRow} key=${t.id} task=${{ ...t, subtasks: [] }} ctx=${ctx} where=${where(t)} />`)}
          </ul>`}
        ${done.length > 0 &&
        html`<h2 class="group">Done</h2>
          <ul class="tasks">
            ${done.map((t) => html`<${TaskRow} key=${t.id} task=${{ ...t, subtasks: [] }} ctx=${ctx} where=${where(t)} />`)}
          </ul>`}`)}
  </main>`;
}

// ---- Prioritise the week with Claude ------------------------------------------------

/**
 * Prioritise with Claude: say what needs achieving over the next week or so,
 * and Claude picks the tasks that matter most, in order, each with a reason.
 * Reorder or drop any of them; "Make these the priorities" sets them (first in
 * Clarity; lists keep their order), as one change to undo. Priorities they'd
 * already marked are shown, and any Claude left out can be kept.
 */
function PrioritiseSheet({ ctx, onClose }) {
  const [goal, setGoal] = usePersistentState('laterbase.weekGoal', '');
  const [stage, setStage] = useState('goal'); // goal → thinking → review
  const [review, setReview] = useState(null);
  const [error, setError] = useState('');

  const ask = async (e) => {
    e.preventDefault();
    setStage('thinking');
    setError('');
    try {
      const { data } = await api('POST', '/api/ai/prioritise', { goal, today: todayIso() });
      setReview(toPriorities(data));
      setStage('review');
    } catch (err) {
      setError(err.message);
      setStage('goal');
    }
  };

  return html`<${Sheet} title="Prioritise" onClose=${onClose}>
    ${stage === 'thinking'
      ? html`<${Thinking}>Claude is working out your week…</${Thinking}>`
      : stage === 'review'
      ? html`<${PriorityReview}
          review=${review}
          setReview=${setReview}
          goal=${goal}
          act=${ctx.act}
          onBack=${() => setStage('goal')}
          onDone=${onClose}
        />`
      : html`<form class="stack plan" onSubmit=${ask}>
          <label class="label" for="week-goal">What needs achieving over the next week or so? (optional)</label>
          <textarea
            id="week-goal"
            rows="3"
            autofocus
            placeholder="e.g. Meter demo on Friday; get the Batri parts ordered"
            value=${goal}
            onInput=${(e) => setGoal(e.target.value)}
          ></textarea>
          <p class="hint">
            Claude picks what matters most, in order, from all your active lists, keeping what you've already marked as a
            priority unless it no longer fits. Those become your priorities at the top of Clarity. You'll see it all first.
          </p>
          ${error && html`<p class="error" role="alert">${error}</p>`}
          <div class="row">
            <button class="ai-button"><${Icon} name="claude" size=${14} />Prioritise</button>
            <button type="button" onClick=${onClose}>Cancel</button>
          </div>
        </form>`}
  </${Sheet}>`;
}

const toPriorities = (data) => ({
  summary: data.summary,
  focus: data.focus.map((f) => ({ ...f, key: nextKey() })),
  earlier: data.earlier ?? [],
});

function PriorityReview({ review, setReview, goal, act, onBack, onDone }) {
  const [busy, setBusy] = useState(false);
  const [revising, setRevising] = useState(false);
  const [earlier, setEarlier] = useState([]);
  const move = (i, by) =>
    setReview((r) => {
      const focus = [...r.focus];
      const [item] = focus.splice(i, 1);
      if (by !== 0) focus.splice(i + by, 0, item);
      return { ...r, focus };
    });

  const apply = async () => {
    setBusy(true);
    const ok = await act(
      'POST',
      '/api/ai/prioritise/apply',
      { focus: review.focus.map((f) => f.id) },
      'Prioritised the week',
    );
    setBusy(false);
    if (ok) onDone();
  };
  // Priorities they already had that aren't in the list now: they stop being priorities unless kept.
  const leaving = review.earlier.filter((t) => !review.focus.some((f) => f.id === t.id));
  const keep = (t) =>
    setReview((r) => ({ ...r, focus: [...r.focus, { ...t, reason: 'You marked it a priority', wasPriority: true, key: nextKey() }] }));

  const revise = async (note) => {
    setRevising(true);
    try {
      const current = { summary: review.summary, focus: review.focus.map((f) => ({ id: f.id, reason: f.reason })) };
      const { data } = await api('POST', '/api/ai/prioritise', { goal, current, note, today: todayIso() });
      setEarlier((e) => [...e, review]);
      setReview(toPriorities(data));
    } finally {
      setRevising(false);
    }
  };
  const back = () => {
    setReview(earlier.at(-1));
    setEarlier((e) => e.slice(0, -1));
  };

  return html`<div class="stack proposal">
    <div class="ai-banner">
      <span class="read-by claude"><${Icon} name="claude" size=${11} />Claude's suggestion</span>
      <span class="hint">${review.summary}</span>
    </div>
    <p class="hint">
      These become your priorities, in this order, at the top of Clarity. Your lists keep their order. One Undo puts it
      all back.
    </p>
    <ol class="priority-list">
      ${review.focus.map((f, i) => {
        const due = f.dueDate ? dueLabel(f.dueDate) : null;
        return html`<li key=${f.key}>
          <span class="rank">${i + 1}</span>
          <div class="priority-body">
            <span class="priority-title">${f.title}</span>
            <span class="priority-meta">
              <span>${f.project ?? 'Inbox'}</span>
              ${f.wasPriority && html`<span class="badge priority"><${Icon} name="flag" size=${11} />Already</span>`}
              ${due && html`<span class=${`badge due ${due.tone}`}>${due.text}</span>`}
            </span>
            <span class="hint">${f.reason}</span>
          </div>
          <div class="priority-moves">
            <button class="icon flip" aria-label=${`Move ${f.title} up`} disabled=${i === 0} onClick=${() => move(i, -1)}>
              <${Icon} name="chevron" size=${16} />
            </button>
            <button
              class="icon"
              aria-label=${`Move ${f.title} down`}
              disabled=${i === review.focus.length - 1}
              onClick=${() => move(i, 1)}
            >
              <${Icon} name="chevron" size=${16} />
            </button>
            <button class="icon" aria-label=${`Leave ${f.title} out`} onClick=${() => move(i, 0)}>
              <${Icon} name="close" size=${16} />
            </button>
          </div>
        </li>`;
      })}
    </ol>
    ${leaving.length > 0 &&
    html`<div class="leaving">
      <p class="hint">No longer priorities unless you keep them:</p>
      <ul>
        ${leaving.map(
          (t) => html`<li key=${t.id}>
            <span><span class="priority-title">${t.title}</span><span class="priority-meta">${t.project ?? 'Inbox'}</span></span>
            <button onClick=${() => keep(t)}><${Icon} name="flag" size=${14} />Keep</button>
          </li>`,
        )}
      </ul>
    </div>`}
    <${ChangeIt} busy=${revising} onAsk=${revise} onBack=${earlier.length > 0 ? back : null} />
    <div class="row">
      <button class="primary" disabled=${busy || revising || review.focus.length === 0} onClick=${apply}>
        ${busy ? 'Applying…' : 'Make these the priorities'}
      </button>
      <button disabled=${busy || revising} onClick=${onBack}>Back</button>
      <button disabled=${busy || revising} onClick=${onDone}>Discard</button>
    </div>
  </div>`;
}

// ---- Sort the Inbox with Claude --------------------------------------------------

/** Claude's sort of the Inbox, ready to edit: every row gets a key. */
function toSortReview(data) {
  return {
    summary: data.summary,
    tasks: data.tasks.map((t) => ({ ...t, key: nextKey() })),
    removals: data.removals.map((r) => ({ ...r, key: nextKey() })),
  };
}

/** Asks Claude where each Inbox task belongs, then shows its suggestion to check. */
function SortInbox({ ctx, onClose }) {
  const [review, setReview] = useState(null);
  const [error, setError] = useState('');
  const ask = async () => {
    setError('');
    setReview(null);
    try {
      const { data } = await api('POST', '/api/ai/sort', { today: todayIso() });
      setReview(toSortReview(data));
    } catch (err) {
      setError(err.message);
    }
  };
  useEffect(() => {
    ask();
  }, []);
  return html`<${Sheet} title="Sort the Inbox" onClose=${onClose}>
    ${error
      ? html`<p class="error" role="alert">${error}</p>
          <div class="row">
            <button class="ai-button" onClick=${ask}><${Icon} name="claude" size=${14} />Try again</button>
            <button onClick=${onClose}>Close</button>
          </div>`
      : !review
      ? html`<${Thinking}>Claude is sorting your Inbox…</${Thinking}>`
      : html`<${SortReview}
          review=${review}
          setReview=${setReview}
          projects=${ctx.allProjects.filter((p) => p.status !== 'archived')}
          act=${ctx.act}
          onDone=${onClose}
        />`}
  </${Sheet}>`;
}

/**
 * Claude's sort of the Inbox, grouped by where each task would go: a project,
 * a new project (its name editable), or staying in the Inbox. Change any
 * task's place or title, keep anything it would remove. Nothing moves until
 * "Apply", and one Undo takes it all back.
 */
function SortReview({ review, setReview, projects, act, onDone }) {
  const [busy, setBusy] = useState(false);
  const [revising, setRevising] = useState(false);
  const [earlier, setEarlier] = useState([]);
  const edit = (fn) =>
    setReview((r) => {
      const next = structuredClone(r);
      fn(next);
      return next;
    });

  const where = (t) => (t.projectId !== null ? `p:${t.projectId}` : t.newProject !== null ? `n:${t.newProject}` : '');
  const moveTo = (i, value) =>
    edit((r) => {
      r.tasks[i].projectId = value.startsWith('p:') ? Number(value.slice(2)) : null;
      r.tasks[i].newProject = value.startsWith('n:') ? value.slice(2) : null;
    });
  const renameNew = (from, to) =>
    edit((r) => {
      for (const t of r.tasks) if (t.newProject === from) t.newProject = to;
    });
  const newNames = [...new Set(review.tasks.filter((t) => t.newProject !== null).map((t) => t.newProject))];
  const rows = review.tasks.map((t, i) => ({ t, i }));
  const groups = [
    ...projects.map((p) => ({ kind: 'project', key: `p:${p.id}`, where: `p:${p.id}`, name: p.name, deferred: p.status === 'deferred' })),
    ...newNames.map((name, n) => ({ kind: 'new', key: `new-${n}`, where: `n:${name}`, name })),
    { kind: 'inbox', key: 'inbox', where: '', name: 'Staying in the Inbox' },
  ]
    .map((g) => ({ ...g, rows: rows.filter(({ t }) => where(t) === g.where) }))
    .filter((g) => g.rows.length > 0);

  const title = (t) => t.title.trim() || t.before.title;
  const changed = (t) => t.projectId !== null || t.newProject !== null || title(t) !== t.before.title;
  const changes = review.tasks.filter(changed).length + review.removals.length;
  const blankName = newNames.some((n) => !n.trim());
  const rowsToSend = () =>
    review.tasks.map((t) => ({
      id: t.id,
      title: title(t),
      projectId: t.projectId,
      newProject: t.newProject === null ? null : t.newProject.trim(),
    }));

  const apply = async () => {
    setBusy(true);
    const removals = review.removals.map((r) => ({ id: r.id, as: r.as }));
    const ok = await act('POST', '/api/ai/sort/apply', { tasks: rowsToSend(), removals }, 'Sorted the Inbox');
    setBusy(false);
    if (ok) onDone();
  };

  const revise = async (note) => {
    setRevising(true);
    try {
      const current = {
        summary: review.summary,
        tasks: rowsToSend(),
        removals: review.removals.map((r) => ({ id: r.id, as: r.as, mergedInto: r.mergedInto ?? null, reason: r.reason ?? '' })),
      };
      const { data } = await api('POST', '/api/ai/sort', { current, note, today: todayIso() });
      setEarlier((e) => [...e, review]);
      setReview(toSortReview(data));
    } finally {
      setRevising(false);
    }
  };
  const back = () => {
    setReview(earlier.at(-1));
    setEarlier((e) => e.slice(0, -1));
  };

  const removalLabel = (r) =>
    r.as === 'done'
      ? 'Mark done'
      : r.mergedIntoTitle
      ? `Merge into “${r.mergedIntoTitle}”${r.mergedIntoProject ? ` in ${r.mergedIntoProject}` : ''}`
      : 'Drop';

  const destination = (t, i) => html`<select
    class="sort-to"
    aria-label=${`Where ${title(t)} goes`}
    value=${where(t)}
    onChange=${(e) => moveTo(i, e.target.value)}
  >
    <option value="">Inbox</option>
    ${projects.map((p) => html`<option value=${`p:${p.id}`}>${p.name}</option>`)}
    ${newNames.map((n) => html`<option value=${`n:${n}`}>${n.trim() || 'New project'} (new)</option>`)}
  </select>`;

  return html`<div class="stack proposal">
    <div class="ai-banner">
      <span class="read-by claude"><${Icon} name="claude" size=${11} />Claude's suggestion</span>
      <span class="hint">${review.summary}</span>
    </div>
    <p class="hint">
      Change where anything goes, or its title. Nothing moves until you apply it, and one Undo takes it all back.
    </p>
    <div class="sort-groups">
      ${groups.map(
        (g) => html`<section key=${g.key} class=${`sort-group ${g.kind}`}>
          <h3>
            ${g.kind === 'new'
              ? html`<input
                    type="text"
                    class="new-project"
                    aria-label="New project's name"
                    placeholder="Name the new project"
                    maxlength="200"
                    value=${g.name}
                    onInput=${(e) => renameNew(g.name, e.target.value)}
                  />
                  <span class="badge new">New project</span>`
              : html`<span class="sort-name">${g.name}</span>${g.deferred && html`<span class="badge">Deferred</span>`}`}
            <span class="count">${g.rows.length}</span>
          </h3>
          <ul>
            ${g.rows.map(
              ({ t, i }) => html`<li key=${t.key}>
                <${TitleBox}
                  value=${t.title}
                  aria-label="Task"
                  placeholder=${t.before.title}
                  onValue=${(value) => edit((r) => (r.tasks[i].title = value))}
                />
                ${title(t) !== t.before.title && html`<p class="was">was “${t.before.title}”</p>`}
                <div class="sort-foot">
                  ${destination(t, i)}
                  ${t.before.subtasks > 0 &&
                  html`<span class="hint">${t.before.subtasks} ${t.before.subtasks === 1 ? 'step goes' : 'steps go'} with it</span>`}
                </div>
              </li>`,
            )}
          </ul>
        </section>`,
      )}
    </div>
    ${review.removals.length > 0 &&
    html`<div class="removals">
      <h3>To remove</h3>
      <ul>
        ${review.removals.map(
          (r, i) => html`<li key=${r.key}>
            <div class="removal-head">
              <span class="removal-title">${r.before.title}</span>
              <span class=${`badge ${r.as === 'done' ? 'done-badge' : 'drop'}`}>${removalLabel(r)}</span>
            </div>
            <p class="hint">${r.reason}</p>
            <button
              type="button"
              class="link"
              onClick=${() =>
                edit((x) => {
                  const [kept] = x.removals.splice(i, 1);
                  x.tasks.push({ key: nextKey(), id: kept.id, title: kept.before.title, projectId: null, newProject: null, before: kept.before });
                })}
            >
              Keep it
            </button>
          </li>`,
        )}
      </ul>
    </div>`}
    <${ChangeIt} busy=${revising} onAsk=${revise} onBack=${earlier.length > 0 ? back : null} />
    ${blankName && html`<p class="hint">Give the new project a name to apply this.</p>`}
    <div class="row">
      <button class="primary" disabled=${busy || revising || changes === 0 || blankName} onClick=${apply}>
        ${busy ? 'Applying…' : `Apply ${changes} ${changes === 1 ? 'change' : 'changes'}`}
      </button>
      <button disabled=${busy || revising} onClick=${onDone}>Discard</button>
    </div>
  </div>`;
}

/**
 * The full form for a new task, opened from "Add task" or a list's "+".
 * "Tidy with Claude" fills in a description and sub-tasks to check first.
 */
function NewTaskSheet({ projectId, ctx, onClose }) {
  const [form, setForm] = useState({
    title: '',
    notes: '',
    dueDate: '',
    repeat: '',
    projectId: projectId === null ? '' : String(projectId),
  });
  const [subtasks, setSubtasks] = useState([]);
  const [busy, setBusy] = useState(false);
  const [tidy, setTidy] = useState(null);
  const [tidyBusy, setTidyBusy] = useState(false);
  const [error, setError] = useState('');
  const field = (name) => ({
    value: form[name],
    onInput: (e) => setForm({ ...form, [name]: e.target.value }),
  });
  const projects = ctx.allProjects.filter((p) => p.status !== 'archived');
  const where = projects.find((p) => String(p.id) === form.projectId)?.name ?? 'Inbox';
  const projectIdValue = form.projectId === '' ? null : Number(form.projectId);

  const askClaude = async () => {
    setTidyBusy(true);
    setError('');
    try {
      const { data } = await api('POST', '/api/ai/task', {
        title: form.title.trim(),
        notes: form.notes,
        projectId: projectIdValue,
        dueDate: form.dueDate || null,
        today: todayIso(),
      });
      setTidy({ before: { form, subtasks } });
      setForm({ ...form, title: data.title, notes: data.notes ?? form.notes });
      setSubtasks([...subtasks, ...data.subtasks.map((title) => ({ key: nextKey(), title }))]);
    } catch (err) {
      setError(err.message);
    } finally {
      setTidyBusy(false);
    }
  };

  const save = async (e) => {
    e.preventDefault();
    if (!form.title.trim()) return;
    setBusy(true);
    const subs = filledTitles(subtasks);
    const task = {
      title: form.title.trim(),
      notes: form.notes.trim() || null,
      dueDate: form.dueDate || null,
      projectId: projectIdValue,
      repeat: form.repeat || null,
    };
    const created =
      subs.length > 0
        ? await ctx.act('POST', '/api/quick-add/confirm', { tasks: [{ ...task, subtasks: subs }] }, `Added to ${where}`)
        : await ctx.act('POST', '/api/tasks', { ...task, notes: task.notes ?? undefined }, `Added to ${where}`);
    setBusy(false);
    if (created) onClose();
  };

  return html`<${Sheet} title=${`New task · ${where}`} onClose=${onClose}>
    ${ctx.ai &&
    (tidy
      ? html`<${AiBanner}
          onUndo=${() => {
            setForm(tidy.before.form);
            setSubtasks(tidy.before.subtasks);
            setTidy(null);
          }}
        />`
      : html`<${AiButton} busy=${tidyBusy} disabled=${!form.title.trim()} onClick=${askClaude}>
          Tidy with Claude
        </${AiButton}>`)}
    ${error && html`<p class="error" role="alert">${error}</p>`}
    <form class="task-form" onSubmit=${save}>
      <label>Title <input type="text" class="title-input" required autofocus ...${field('title')} /></label>
      <label>Notes <textarea rows="3" ...${field('notes')}></textarea></label>
      <${SubtaskDrafts} items=${subtasks} setItems=${setSubtasks} title="Sub-tasks" />
      <div class="two">
        <label>Due <input type="date" ...${field('dueDate')} /></label>
        <label
          >Project
          <select ...${field('projectId')}>
            <option value="">Inbox</option>
            ${projects.map((p) => html`<option value=${String(p.id)}>${p.name}</option>`)}
          </select>
        </label>
      </div>
      <label
        >Repeats
        <select ...${field('repeat')}>
          <option value="">Never</option>
          ${Object.entries(REPEAT_LABELS).map(([v, label]) => html`<option value=${v}>${label}</option>`)}
        </select>
      </label>
      <div class="actions">
        <span class="meta"></span>
        <button class="primary" disabled=${busy || !form.title.trim()}>${busy ? 'Adding…' : 'Add task'}</button>
      </div>
    </form>
  </${Sheet}>`;
}

// ---- History -------------------------------------------------------------------

const ACTOR_LABELS = { web: 'You', api: 'API', mcp: 'Claude', ai: 'AI', import: 'Import', system: 'System' };
const clockFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

/** "Today", "Yesterday", or the date, for grouping History. */
function dayLabel(at) {
  const d = new Date(at);
  const day = (x) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (day(d) === day(now)) return 'Today';
  if (day(d) === day(yesterday)) return 'Yesterday';
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  }).format(d);
}

function History({ act }) {
  const [events, setEvents] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setEvents((await api('GET', '/api/events?limit=200')).data);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (error) return html`<main class="history"><p class="error">${error}</p></main>`;
  if (!events) return html`<main class="history"><p class="loading">Loading…</p></main>`;

  // One entry per batch: a change and everything it caused.
  const batches = [];
  for (const e of events) {
    const last = batches.at(-1);
    if (last && last.batchId === e.batchId) last.events.push(e);
    else batches.push({ batchId: e.batchId, at: e.at, actor: e.actor, undoneAt: e.undoneAt, events: [e] });
  }

  // Then one group per day.
  const days = [];
  for (const b of batches) {
    const label = dayLabel(b.at);
    if (days.at(-1)?.label === label) days.at(-1).batches.push(b);
    else days.push({ label, batches: [b] });
  }

  return html`<main class="history">
    <h2>History</h2>
    <p class="hint">Every change, newest first, and who made it. Undo works while nothing in it has changed since.</p>
    ${days.map(
      (d) => html`<h3 class="day">${d.label}</h3>
        <ol class="events">
          ${d.batches.map((b) => {
            const summaries = [...new Set(b.events.map((e) => e.summary))].reverse();
            return html`<li class=${`${b.undoneAt ? 'undone' : ''} by-${b.actor}`}>
              <div class="event-head">
                <span class=${`actor ${b.actor}`}>
                  ${(b.actor === 'mcp' || b.actor === 'ai') && html`<${Icon} name="claude" size=${11} />`}
                  ${ACTOR_LABELS[b.actor] ?? b.actor}
                </span>
                <time datetime=${b.at}>${clockFormat.format(new Date(b.at))}</time>
                ${b.undoneAt
                  ? html`<span class="badge">Undone</span>`
                  : html`<button
                      class="undo"
                      onClick=${async () => {
                        await act('POST', `/api/batches/${b.batchId}/undo`, undefined, 'Undone');
                        load();
                      }}
                    >
                      Undo
                    </button>`}
              </div>
              <ul>
                ${summaries.slice(0, 5).map((s) => html`<li>${s}</li>`)}
                ${summaries.length > 5 && html`<li class="more">…and ${summaries.length - 5} more</li>`}
              </ul>
            </li>`;
          })}
        </ol>`,
    )}
    ${batches.length === 0 && html`<p class="empty">Nothing yet. Changes will show here as you make them.</p>`}
  </main>`;
}

// ---- Shared bits for setup and settings ------------------------------------------

const isLocalHost = (hostname) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

/** A read-only value with a Copy button. */
function CopyField({ value, label }) {
  const [copied, setCopied] = useState('');
  const input = useRef(null);
  const timer = useRef(0);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied('Copied ✓');
    } catch {
      // Clipboard needs https; select it so a long-press or Ctrl+C works.
      input.current?.select();
      setCopied('Selected');
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(''), 2500);
  };
  return html`<div class="copy-field">
    <input ref=${input} type="text" readonly value=${value} aria-label=${label} onFocus=${(e) => e.target.select()} />
    <button type="button" class=${copied ? 'copied' : ''} onClick=${copy}>${copied || 'Copy'}</button>
  </div>`;
}

/** New password, typed twice, with live checks. */
function NewPasswordFields({ password, setPassword, again, setAgain, autofocus }) {
  const [show, setShow] = useState(false);
  const long = password.length >= 10;
  const same = again.length > 0 && again === password;
  return html`
    <label for="new-password">New password</label>
    <div class="password-row">
      <input
        id="new-password"
        type=${show ? 'text' : 'password'}
        autocomplete="new-password"
        value=${password}
        onInput=${(e) => setPassword(e.target.value)}
        autofocus=${autofocus}
      />
      <button type="button" class="link" onClick=${() => setShow(!show)}>${show ? 'Hide' : 'Show'}</button>
    </div>
    <label for="new-password-again">Type it again</label>
    <input
      id="new-password-again"
      type=${show ? 'text' : 'password'}
      autocomplete="new-password"
      value=${again}
      onInput=${(e) => setAgain(e.target.value)}
    />
    <ul class="checks">
      <li class=${long ? 'ok' : ''}>At least 10 characters</li>
      <li class=${same ? 'ok' : ''}>Both the same</li>
    </ul>
  `;
}

function addressWarning(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return '';
  }
  if (isLocalHost(url.hostname)) {
    return "This is your own computer: fine for trying things out. The Claude app can't reach it until it's on your server, but Claude Code on this computer can.";
  }
  if (url.protocol === 'http:') {
    return "This address isn't secure (it starts with http://), and Claude only connects over https://. Check Caddy is set up, then open the https:// address instead.";
  }
  return '';
}

/** Shows the address and lets you confirm or change it. */
function AddressEditor({ settings, onSaved, setup }) {
  const current = settings.publicUrl ?? location.origin;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(current);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async (publicUrl) => {
    // Trying it out on this computer: don't pin a local address, or the real one won't work once it's on a server.
    if (setup && !settings.publicUrl && publicUrl === location.origin && isLocalHost(location.hostname)) {
      onSaved(settings);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const { data } = await api('PATCH', '/api/settings', { publicUrl });
      setEditing(false);
      onSaved(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (settings.publicUrlLocked) {
    return html`<p class="address">${settings.publicUrl}</p>
      <p class="hint">Fixed by <code>LATERBASE_PUBLIC_URL</code> in the server's settings.</p>
      ${setup && html`<button class="primary wide" onClick=${() => onSaved(settings)}>Continue</button>`}`;
  }

  if (editing) {
    const warning = addressWarning(value);
    return html`<form
      class="stack"
      onSubmit=${(e) => {
        e.preventDefault();
        save(value);
      }}
    >
      <input type="url" aria-label="Web address" value=${value} onInput=${(e) => setValue(e.target.value)} autofocus />
      ${warning && html`<p class="callout">${warning}</p>`}
      <div class="row">
        <button class="primary" disabled=${busy || !value.trim()}>Save</button>
        <button type="button" onClick=${() => setEditing(false)}>Cancel</button>
      </div>
      ${error && html`<p class="error" role="alert">${error}</p>`}
    </form>`;
  }

  const warning = addressWarning(current);
  const askToConfirm = !setup && !settings.publicUrl && !isLocalHost(location.hostname);
  return html`<p class="address">${current}</p>
    ${warning && html`<p class="callout">${warning}</p>`}
    ${askToConfirm && html`<p class="hint">Not confirmed yet, so it's worked out from each visit. Confirming it is safer.</p>`}
    <div class="row">
      ${(setup || askToConfirm) &&
      html`<button class="primary" disabled=${busy} onClick=${() => save(current)}>
        ${setup ? "Yes, that's right" : 'Confirm it'}
      </button>`}
      <button onClick=${() => setEditing(true)}>Change it</button>
    </div>
    ${error && html`<p class="error" role="alert">${error}</p>`}`;
}

/** How many tasks an import will add, leaving out finished ones if asked. */
function countParsed(tasks, skipDone) {
  return tasks.reduce((n, t) => (t.done && skipDone ? n : n + 1 + countParsed(t.subtasks ?? [], skipDone)), 0);
}

const LIST_EXAMPLE = `Garden
* Shed roof
    * Buy felt
* Plant bulbs (done)
Kitchen
* Fit new tap`;

const AI_LIST_EXAMPLE = `Paste it however it's written. For example:

Garden – shed roof (buy felt first!), plant bulbs ✓
Kitchen: fit new tap
1. Renew the house insurance
2. Book the MOT`;

let draftKeys = 0;
const nextKey = () => `k${++draftKeys}`;
/** Put the cursor in a row just added, once it's on screen. */
const focusRow = (key) => requestAnimationFrame(() => document.querySelector(`[data-key="${key}"]`)?.focus());

/**
 * The editable preview of a list that's been read: the Inbox first, then each
 * project. Every row gets a key so typing keeps focus in the right box.
 */
function toDraft(list) {
  const task = (t) => ({
    key: nextKey(),
    title: t.title,
    done: t.done,
    notedOn: t.notedOn ?? null,
    subtasks: (t.subtasks ?? []).map((s) => ({ key: nextKey(), title: s.title, done: s.done })),
  });
  return [
    { key: 'inbox', inbox: true, name: 'Inbox', deferred: false, tasks: list.inbox.map(task) },
    ...list.projects.map((p) => ({ key: nextKey(), name: p.name, deferred: p.deferred, tasks: p.tasks.map(task) })),
  ];
}

/** Back to the shape the server imports, leaving out rows with no title. */
function fromDraft(groups) {
  const tasks = (ts) =>
    ts
      .filter((t) => t.title.trim())
      .map((t) => ({
        title: t.title.trim(),
        done: t.done,
        notedOn: t.notedOn,
        subtasks: t.subtasks.filter((s) => s.title.trim()).map((s) => ({ title: s.title.trim(), done: s.done })),
      }));
  const [inbox, ...projects] = groups;
  return {
    inbox: tasks(inbox.tasks),
    projects: projects.map((p) => ({ name: p.name.trim(), deferred: p.deferred, tasks: tasks(p.tasks) })),
  };
}

/**
 * Paste a list, check what was read, import it. Claude reads any format when
 * the server has a key (`ai`); otherwise the format rules do. Either way the
 * result is an editable preview, and nothing is added until Import.
 */
function ImportList({ ai, onImported, continueLabel, onContinue }) {
  const [text, setText] = useState('');
  const [skipDone, setSkipDone] = useState(true);
  const [review, setReview] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (fn) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const read = (e) => {
    e.preventDefault();
    run(async () => {
      const { data } = await api('POST', '/api/import/read', { text });
      setReview({ groups: toDraft(data.list), readBy: data.readBy, notice: data.notice });
    });
  };

  if (result) {
    return html`<div class="success">
      <p>
        <strong>✓ Added ${result.tasks} ${result.tasks === 1 ? 'task' : 'tasks'}</strong>
        ${result.projects > 0 && html` in ${result.projects} ${result.projects === 1 ? 'project' : 'projects'}`}.
      </p>
      <p class="hint">Changed your mind? You can undo the whole import from History.</p>
      ${onContinue
        ? html`<button class="primary wide" onClick=${onContinue}>${continueLabel}</button>`
        : html`<button
            onClick=${() => {
              setResult(null);
              setReview(null);
              setText('');
            }}
          >
            Import another list
          </button>`}
    </div>`;
  }

  if (review) {
    return html`<${ListReview}
      review=${review}
      setReview=${setReview}
      skipDone=${skipDone}
      setSkipDone=${setSkipDone}
      busy=${busy}
      error=${error}
      onBack=${() => {
        setReview(null);
        setError('');
      }}
      onImport=${(list) =>
        run(async () => {
          setResult((await api('POST', '/api/import', { list, skipDone })).data);
          onImported?.();
        })}
    />`;
  }

  return html`<form class="stack" onSubmit=${read}>
    <textarea
      rows="9"
      class="list-input"
      aria-label="Your list"
      placeholder=${ai ? AI_LIST_EXAMPLE : LIST_EXAMPLE}
      value=${text}
      onInput=${(e) => setText(e.target.value)}
    ></textarea>
    ${ai
      ? html`<p class="hint ai-note">
          <${Icon} name="claude" size=${14} />
          <span>Any format works: Claude reads it and shows you what it found. You can change anything before it's added.</span>
        </p>`
      : html`<details class="how-it-reads">
          <summary>How it reads your list</summary>
          <ul>
            <li>Each bullet (<code>*</code>, <code>-</code> or <code>+</code>) is a task. Indented bullets are sub-tasks.</li>
            <li>A line without a bullet starts a project.</li>
            <li>Bullets under a date like <code>02/03/26</code>, or at the very top, go in your Inbox.</li>
            <li><code>(done)</code> at the end, or <code>[x]</code>, marks a task as done.</li>
            <li>A project with just <code>Defer</code> under it is put aside for later.</li>
            <li>You'll see what it found, and can fix it, before anything is added.</li>
          </ul>
        </details>`}
    <button class="primary" disabled=${busy || !text.trim()}>
      ${busy ? (ai ? 'Claude is reading it…' : 'Reading…') : ai ? 'Read my list' : 'Preview'}
    </button>
    ${error && html`<p class="error" role="alert">${error}</p>`}
  </form>`;
}

/** The editable preview: rename, move, tick, remove or add before importing. */
function ListReview({ review, setReview, skipDone, setSkipDone, busy, error, onBack, onImport }) {
  const { groups, readBy, notice } = review;
  /** Change a copy of the draft. */
  const edit = (fn) =>
    setReview((r) => {
      const next = structuredClone(r.groups);
      fn(next);
      return { ...r, groups: next };
    });

  const list = fromDraft(groups);
  const inboxCount = countParsed(list.inbox, skipDone);
  const total = inboxCount + list.projects.reduce((n, p) => n + countParsed(p.tasks, skipDone), 0);
  const unnamed = groups.some((g) => !g.inbox && !g.name.trim());
  const projectCount = list.projects.length;

  const row = (item, { gi, ti, si }) => {
    const sub = si !== undefined;
    const target = (d) => (sub ? d[gi].tasks[ti].subtasks[si] : d[gi].tasks[ti]);
    const label = item.title.trim() || 'this task';
    return html`<div class=${`draft-row ${item.done ? 'done' : ''} ${item.done && skipDone ? 'left-out' : ''}`}>
      <input
        type="checkbox"
        class="draft-done"
        checked=${item.done}
        aria-label=${`${label} is already done`}
        title="Already done"
        onChange=${(e) => edit((d) => (target(d).done = e.target.checked))}
      />
      <input
        type="text"
        class="draft-title"
        value=${item.title}
        aria-label=${sub ? 'Sub-task' : 'Task'}
        placeholder=${sub ? 'Sub-task' : 'Task'}
        data-key=${item.key}
        onInput=${(e) => edit((d) => (target(d).title = e.target.value))}
      />
      ${!sub &&
      groups.length > 1 &&
      html`<select
        class="draft-move"
        aria-label=${`Move ${label} to`}
        value=""
        onChange=${(e) => {
          const to = e.target.value;
          edit((d) => {
            const [moved] = d[gi].tasks.splice(ti, 1);
            d.find((g) => g.key === to).tasks.push(moved);
          });
        }}
      >
        <option value="" disabled>Move…</option>
        ${groups
          .filter((o) => o.key !== groups[gi].key)
          .map((o) => html`<option value=${o.key}>${o.inbox ? 'Inbox' : o.name.trim() || 'Unnamed project'}</option>`)}
      </select>`}
      <button
        type="button"
        class="icon"
        aria-label=${`Remove ${label}`}
        onClick=${() => edit((d) => (sub ? d[gi].tasks[ti].subtasks.splice(si, 1) : d[gi].tasks.splice(ti, 1)))}
      >
        <${Icon} name="close" size=${16} />
      </button>
    </div>`;
  };

  return html`<div class="stack review">
    <div class="review-head">
      <p>
        <strong>${total} ${total === 1 ? 'task' : 'tasks'}</strong>${projectCount > 0 &&
        ` in ${projectCount} ${projectCount === 1 ? 'project' : 'projects'}`}${inboxCount > 0 &&
        `, ${inboxCount} in your Inbox`}.
      </p>
      ${readBy === 'claude'
        ? html`<span class="read-by claude"><${Icon} name="claude" size=${11} />Read by Claude</span>`
        : html`<span class="read-by">Read by format rules</span>`}
    </div>
    <p class="hint">
      Check it over: fix anything that's wrong, move tasks, or remove what you don't want. Nothing is added until you
      press Import.
    </p>
    ${notice && html`<p class="callout">${notice}</p>`}

    <div class="draft">
      ${groups.map(
        (g, gi) => html`<section key=${g.key} class=${`draft-group ${g.inbox ? 'inbox' : ''} ${g.deferred ? 'deferred' : ''}`}>
          <div class="draft-head">
            ${g.inbox
              ? html`<h4><span class="dot" aria-hidden="true"></span>Inbox</h4>`
              : html`<input
                    type="text"
                    class="draft-name"
                    value=${g.name}
                    aria-label="Project name"
                    placeholder="Project name"
                    data-key=${g.key}
                    onInput=${(e) => edit((d) => (d[gi].name = e.target.value))}
                  />
                  <label class="draft-deferred">
                    <input
                      type="checkbox"
                      checked=${g.deferred}
                      onChange=${(e) => edit((d) => (d[gi].deferred = e.target.checked))}
                    />
                    Deferred
                  </label>
                  <button
                    type="button"
                    class="icon"
                    aria-label=${`Remove project ${g.name.trim() || ''} and its tasks`}
                    onClick=${() => edit((d) => d.splice(gi, 1))}
                  >
                    <${Icon} name="close" size=${16} />
                  </button>`}
          </div>
          ${g.tasks.length > 0 &&
          html`<ul class="draft-tasks">
            ${g.tasks.map(
              (t, ti) => html`<li key=${t.key}>
                ${row(t, { gi, ti })}
                ${t.subtasks.length > 0 &&
                html`<ul class="draft-subtasks">
                  ${t.subtasks.map((s, si) => html`<li key=${s.key}>${row(s, { gi, ti, si })}</li>`)}
                </ul>`}
              </li>`,
            )}
          </ul>`}
          <button
            type="button"
            class="link draft-add"
            onClick=${() => {
              const key = nextKey();
              edit((d) => d[gi].tasks.push({ key, title: '', done: false, notedOn: null, subtasks: [] }));
              focusRow(key);
            }}
          >
            <${Icon} name="plus" size=${14} />Add a task
          </button>
        </section>`,
      )}
      <button
        type="button"
        class="add-project"
        onClick=${() => {
          const key = nextKey();
          edit((d) => d.push({ key, name: '', deferred: false, tasks: [] }));
          focusRow(key);
        }}
      >
        <${Icon} name="plus" size=${14} />New project
      </button>
    </div>

    <label class="toggle-row">
      <input type="checkbox" checked=${skipDone} onChange=${(e) => setSkipDone(e.target.checked)} />
      Leave out things already marked done
    </label>
    ${unnamed && html`<p class="error">Give every project a name, or remove it.</p>`}
    <div class="row">
      <button class="primary" disabled=${busy || total === 0 || unnamed} onClick=${() => onImport(list)}>
        ${busy ? 'Importing…' : `Import ${total} ${total === 1 ? 'task' : 'tasks'}`}
      </button>
      <button disabled=${busy} onClick=${onBack}>Back to the text</button>
    </div>
    ${error && html`<p class="error" role="alert">${error}</p>`}
  </div>`;
}

/** The connector address and how to add it to Claude. */
function ConnectClaude({ settings }) {
  const url = settings.mcpUrl;
  const host = new URL(url);
  const local = isLocalHost(host.hostname);
  const [how, setHow] = useState(local ? 'code' : 'app');
  const insecure = host.protocol === 'http:' && !local;
  return html`<div class="stack">
    <p class="label">Address for Claude</p>
    <${CopyField} value=${url} label="Address for Claude" />
    <div class="seg" role="tablist" aria-label="Where you use Claude">
      <button role="tab" aria-selected=${how === 'app'} class=${how === 'app' ? 'on' : ''} onClick=${() => setHow('app')}>
        Claude app
      </button>
      <button role="tab" aria-selected=${how === 'code'} class=${how === 'code' ? 'on' : ''} onClick=${() => setHow('code')}>
        Claude Code
      </button>
    </div>
    ${how === 'app'
      ? html`
          ${local &&
          html`<p class="callout">The Claude app can't reach this computer. Connect it once the Laterbase is on your server.</p>`}
          ${insecure &&
          html`<p class="callout">Claude needs an https:// address. Set up Caddy first, then open the https:// address.</p>`}
          <ol class="how">
            <li>In Claude (claude.ai or the desktop app), open <strong>Settings → Connectors</strong>.</li>
            <li>Choose <strong>Add custom connector</strong>.</li>
            <li>Name it <strong>Laterbase</strong> and paste the address above.</li>
            <li>Click <strong>Connect</strong>, then <strong>Allow</strong>.</li>
          </ol>
        `
      : html`
          <ol class="how">
            <li>Run this in a terminal:</li>
          </ol>
          <${CopyField} value=${`claude mcp add --transport http laterbase ${url}`} label="Command for Claude Code" />
          <ol class="how" start="2">
            <li>In Claude Code, type <code>/mcp</code>, pick <strong>laterbase</strong> and sign in.</li>
          </ol>
        `}
  </div>`;
}

/** Apps connected through OAuth, optionally checking for new ones every few seconds. */
function Connections({ watch }) {
  const [connections, setConnections] = useState(null);
  const load = useCallback(async () => {
    try {
      setConnections((await api('GET', '/api/connections')).data);
    } catch {
      // Keep what we had; the next check may work.
    }
  }, []);
  useEffect(() => {
    load();
    if (!watch) return;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [load, watch]);

  const disconnect = async (c) => {
    if (!confirm(`Disconnect ${c.clientName}? It will need your permission again to reconnect.`)) return;
    await api('DELETE', `/api/connections/${c.clientId}`).catch(() => {});
    load();
  };

  if (!connections) return null;
  if (watch) {
    return connections.length
      ? html`<p class="status ok">✓ ${connections.map((c) => c.clientName).join(', ')} connected</p>`
      : html`<p class="status waiting"><span class="pulse" aria-hidden="true"></span>Waiting for Claude to connect…</p>`;
  }
  return html`<div class="connections">
    <h4>Connected apps</h4>
    ${connections.length === 0
      ? html`<p class="empty">None yet.</p>`
      : html`<ul>
          ${connections.map(
            (c) => html`<li>
              <strong>${c.clientName}</strong>
              <span class="when">since ${dayFormat.format(new Date(c.connectedAt))}</span>
              <button class="danger" onClick=${() => disconnect(c)}>Disconnect</button>
            </li>`,
          )}
        </ul>`}
  </div>`;
}

function useSettings() {
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api('GET', '/api/settings').then(
      (r) => setSettings(r.data),
      (err) => setError(err.message),
    );
  }, []);
  return { settings, setSettings, error };
}

// ---- Setup (first run) -------------------------------------------------------------

const SETUP_STEPS = [
  { id: 'code', label: 'Code' },
  { id: 'password', label: 'Password' },
  { id: 'address', label: 'Address' },
  { id: 'list', label: 'Your list' },
  { id: 'claude', label: 'Claude' },
];

function Setup({ session, onDone }) {
  const [step, setStep] = useState(session.setupNeeded ? 'code' : 'address');
  const [code, setCode] = useState('');
  const index = SETUP_STEPS.findIndex((s) => s.id === step);
  const next = () => {
    setStep(SETUP_STEPS[index + 1].id);
    window.scrollTo(0, 0);
  };
  const finish = async () => {
    await api('PATCH', '/api/settings', { setupComplete: true }).catch(() => {});
    onDone();
  };

  return html`<main class="setup">
    <p class="wordmark"><span class="the">The</span><span>Laterbase<span class="dot">.</span></span></p>
    <ol class="progress" aria-label="Setup steps">
      ${SETUP_STEPS.map(
        (s, i) => html`<li class=${i < index ? 'done' : i === index ? 'on' : ''} aria-current=${i === index ? 'step' : undefined}>
          <span>${s.label}</span>
        </li>`,
      )}
    </ol>
    <div class="setup-card">
      ${step === 'code' && html`<${CodeStep} code=${code} setCode=${setCode} onNext=${next} />`}
      ${step === 'password' && html`<${PasswordStep} code=${code} onNext=${next} onBack=${() => setStep('code')} />`}
      ${step === 'address' && html`<${AddressStep} onNext=${next} />`}
      ${step === 'list' && html`<${ListStep} onNext=${next} />`}
      ${step === 'claude' && html`<${ClaudeStep} onFinish=${finish} />`}
    </div>
  </main>`;
}

function CodeStep({ code, setCode, onNext }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const local = isLocalHost(location.hostname);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/setup/check', { code });
      onNext();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return html`<form class="stack" onSubmit=${submit}>
    <h1>Welcome to your Laterbase<span class="accent">.</span></h1>
    <p class="lead">
      Five quick steps and you're in. First, a check that it's really you: the server shows a one-time setup code when
      it starts.
    </p>
    <div class="where">
      ${local
        ? html`<p>Look in the terminal where you started the Laterbase.</p>`
        : html`<p>On your server, in the Laterbase folder, run:</p>
            <${CopyField} value="docker compose logs laterbase" label="Command that shows the setup code" />`}
    </div>
    <label class="label" for="setup-code">Setup code</label>
    <input
      id="setup-code"
      class="code-input"
      type="text"
      autocomplete="one-time-code"
      autocapitalize="characters"
      spellcheck="false"
      placeholder="ABCD-EFGH"
      value=${code}
      onInput=${(e) => setCode(e.target.value)}
      autofocus
    />
    <button class="primary wide" disabled=${busy || !code.trim()}>${busy ? 'Checking…' : 'Continue'}</button>
    ${error && html`<p class="error" role="alert">${error}</p>`}
  </form>`;
}

function PasswordStep({ code, onNext, onBack }) {
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const ready = password.length >= 10 && password === again;
  const submit = async (e) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await api('POST', '/api/setup', { code, password });
      onNext();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };
  return html`<form class="stack" onSubmit=${submit}>
    <h1>Choose a password</h1>
    <p class="lead">
      You'll use it to sign in on your phone and computer, and to let Claude in. A short sentence works well: easy to
      remember, hard to guess.
    </p>
    <input type="text" name="username" autocomplete="username" value="laterbase" hidden />
    <${NewPasswordFields} password=${password} setPassword=${setPassword} again=${again} setAgain=${setAgain} autofocus />
    <button class="primary wide" disabled=${busy || !ready}>${busy ? 'Saving…' : 'Set password'}</button>
    <p class="hint">Tip: let your browser or password manager save it.</p>
    ${error &&
    html`<p class="error" role="alert">
      ${error.message}
      ${error.status === 401 && html` <button type="button" class="link" onClick=${onBack}>Enter the code again</button>`}
    </p>`}
  </form>`;
}

function AddressStep({ onNext }) {
  const { settings, error } = useSettings();
  if (error) return html`<p class="error">${error}</p>`;
  if (!settings) return html`<p class="loading">Loading…</p>`;
  return html`<div class="stack">
    <h1>Is this your address?</h1>
    <p class="lead">
      You're signed in. This is the web address of your Laterbase: Claude uses it to connect, so it should be the one
      you'll always use.
    </p>
    <${AddressEditor} settings=${settings} onSaved=${onNext} setup />
  </div>`;
}

function ListStep({ onNext }) {
  const [imported, setImported] = useState(false);
  const { settings } = useSettings();
  return html`<div class="stack">
    <h1>Bring your list over</h1>
    <p class="lead">
      Paste your old to-do list from Obsidian, Notes or anywhere else, and it'll be sorted into projects for you. You
      can also do this later in Settings.
    </p>
    <${ImportList} ai=${settings?.aiImport} continueLabel="Continue" onContinue=${onNext} onImported=${() => setImported(true)} />
    ${!imported && html`<button class="link skip" onClick=${onNext}>Skip this step →</button>`}
  </div>`;
}

function ClaudeStep({ onFinish }) {
  const { settings, error } = useSettings();
  const [busy, setBusy] = useState(false);
  if (error) return html`<p class="error">${error}</p>`;
  if (!settings) return html`<p class="loading">Loading…</p>`;
  return html`<div class="stack">
    <h1>Connect Claude</h1>
    <p class="lead">
      Optional, but it's where your Laterbase gets clever: Claude can add tasks for you, tidy your Inbox and run a
      weekly review with you.
    </p>
    <${ConnectClaude} settings=${settings} />
    <${Connections} watch />
    <button
      class="primary wide"
      disabled=${busy}
      onClick=${() => {
        setBusy(true);
        onFinish();
      }}
    >
      Finish
    </button>
    <p class="hint center">Not now? You can connect Claude any time from Settings.</p>
  </div>`;
}

// ---- Settings ----------------------------------------------------------------------

/**
 * Settings, grouped: this device, Claude, your lists, and security. Things you
 * rarely touch are folded away behind a one-line summary.
 */
function SettingsPage({ onLogout, onChanged }) {
  const { settings, setSettings, error } = useSettings();
  if (error) return html`<main class="settings"><p class="error">${error}</p></main>`;
  if (!settings) return html`<main class="settings"><p class="loading">Loading…</p></main>`;
  const head = (icon, title, note) => html`<div class="card-head">
    <span class="tile"><${Icon} name=${icon} /></span>
    <h3>${title}</h3>
    ${note && html`<span class="card-note">${note}</span>`}
  </div>`;
  /** A card folded down to its heading and a short summary until opened. */
  const fold = (id, icon, title, summary, body, tone = '') => html`<details class=${`card fold ${tone}`} id=${`settings-${id}`}>
    <summary>
      <span class="tile"><${Icon} name=${icon} /></span>
      <span class="fold-title">${title}</span>
      <span class="card-note">${summary}</span>
      <span class="caret"><${Icon} name="chevron" size=${14} /></span>
    </summary>
    <div class="fold-body">${body}</div>
  </details>`;
  const ai = settings.ai;
  return html`<main class="settings">
    <h2>Settings</h2>

    <h3 class="settings-group">This device</h3>
    <section class="card" id="settings-appearance">
      ${head('theme', 'Appearance')}
      <${ThemePicker} />
    </section>
    <section class="card" id="settings-reminders">
      ${head('bell', 'Morning reminder')}
      <${ReminderSettings} />
    </section>

    <h3 class="settings-group">Claude</h3>
    ${fold(
      'claude',
      'claude',
      'Connect Claude',
      'Claude app or Claude Code',
      html`<${ConnectClaude} settings=${settings} /><${Connections} />`,
      'claude',
    )}
    ${ai.available &&
    fold(
      'ai',
      'claude',
      'Claude API key',
      ai.keySet ? '✓ On' : 'Off: add one to use Plan and Prioritise',
      html`<${AiKey} settings=${settings} onSaved=${setSettings} />`,
      'claude',
    )}

    <h3 class="settings-group">Your lists</h3>
    ${fold(
      'import',
      'import',
      'Bring in a list',
      'Paste from Obsidian, Notes…',
      html`<${ImportList} ai=${settings.aiImport} onImported=${onChanged} />`,
    )}
    <section class="card row-card" id="settings-backup">
      <span class="tile"><${Icon} name="database" /></span>
      <div>
        <h3>Backup</h3>
        <p class="hint">All your tasks and history, as one file.</p>
      </div>
      <a class="button dark" href="/api/backup" download><${Icon} name="import" />Download</a>
    </section>

    <h3 class="settings-group">Security and access</h3>
    ${fold('password', 'lock', 'Password', '', html`<${ChangePassword} />`)}
    ${fold(
      'address',
      'globe',
      'Web address',
      settings.publicUrl ?? '',
      html`<${AddressEditor} settings=${settings} onSaved=${setSettings} />`,
    )}
    ${fold('tokens', 'key', 'API tokens', 'For scripts', html`<${Tokens} settings=${settings} />`)}

    <button class="sign-out narrow-only" onClick=${onLogout}>Sign out of this device</button>
  </main>`;
}

const THEMES = [
  ['system', 'Match this device'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];

/** Light, dark, or whatever the device uses. Kept on this device only (theme.js applies it on load). */
function ThemePicker() {
  const [theme, setTheme] = usePersistentState('laterbase.theme', 'system');
  useEffect(() => window.laterbaseTheme?.(theme), [theme]);
  return html`<div class="stack">
    <div class="segmented" role="radiogroup" aria-label="Appearance">
      ${THEMES.map(
        ([value, label]) => html`<button
          type="button"
          role="radio"
          aria-checked=${theme === value}
          class=${theme === value ? 'on' : ''}
          onClick=${() => setTheme(value)}
        >
          ${label}
        </button>`,
      )}
    </div>
  </div>`;
}

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const urlBase64ToUint8Array = (b64) => {
  const raw = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

/**
 * One notification each morning, on the devices you turn it on for: what's
 * due today, overdue, back from snooze, and your priorities. Nothing is sent
 * on a day with nothing to say.
 */
function ReminderSettings() {
  const [state, setState] = useState(null);
  const [subscription, setSubscription] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api('GET', '/api/reminders').then(
      (r) => setState(r.data),
      (err) => setError(err.message),
    );
    if (pushSupported()) {
      navigator.serviceWorker.ready.then((reg) => reg.pushManager.getSubscription()).then(setSubscription, () => {});
    }
  }, []);

  const run = async (fn) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await fn();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const turnOn = () =>
    run(async () => {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Notifications are blocked for this site. Allow them in the browser’s settings, then try again.');
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(state.publicKey) });
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const { data } = await api('POST', '/api/reminders/subscribe', { subscription: sub.toJSON(), timeZone });
      setSubscription(sub);
      setState(data);
    });
  const turnOff = () =>
    run(async () => {
      const { data } = await api('POST', '/api/reminders/unsubscribe', { endpoint: subscription.endpoint });
      await subscription.unsubscribe().catch(() => {});
      setSubscription(null);
      setState(data);
    });
  const setTime = (time) =>
    run(async () => {
      const { data } = await api('PATCH', '/api/reminders', { time });
      setState(data);
    });
  const test = () =>
    run(async () => {
      const { data } = await api('POST', '/api/reminders/test');
      setMessage(data.sent ? `Sent to ${data.sent} ${data.sent === 1 ? 'device' : 'devices'}.` : 'No device got it. Turn it on here first.');
    });

  if (error && !state) return html`<p class="error">${error}</p>`;
  if (!state) return html`<p class="loading">Loading…</p>`;
  return html`<div class="stack">
    <p class="hint">What's due, overdue, back from snooze, and your priorities. Quiet days are skipped.</p>
    ${!pushSupported()
      ? html`<p class="hint">Not available in this browser. On an iPhone, add the app to your Home Screen first.</p>`
      : subscription
      ? html`<div class="row">
          <span class="status ok">On for this device</span>
          <button disabled=${busy} onClick=${turnOff}>Turn off here</button>
          <button disabled=${busy} onClick=${test}>Send one now</button>
        </div>`
      : html`<div class="row"><button class="primary" disabled=${busy} onClick=${turnOn}><${Icon} name="bell" size=${16} />Turn on for this device</button></div>`}
    ${state.devices > 0 &&
    html`<label class="inline-field"
      >Send it at
      <input type="time" value=${state.time ?? '08:00'} onChange=${(e) => e.target.value && setTime(e.target.value)} />
      <span class="meta">${state.timeZone ?? ''} · ${state.devices} ${state.devices === 1 ? 'device' : 'devices'}</span>
    </label>`}
    ${message && html`<p class="hint">${message}</p>`}
    ${error && html`<p class="error" role="alert">${error}</p>`}
  </div>`;
}

/** The Claude API key for the app's own AI. Claude checks it before it's saved; it's never shown again. */
function AiKey({ settings, onSaved }) {
  const { keySet, keyHint, keyLocked } = settings.ai;
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved((await api('PUT', '/api/settings/ai-key', { key })).data);
      setKey('');
      setEditing(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!confirm('Remove the Claude API key? Lists will be read with the format rules again.')) return;
    try {
      onSaved((await api('DELETE', '/api/settings/ai-key')).data);
    } catch (err) {
      setError(err.message);
    }
  };

  const about = html`<p class="hint">Powers Plan, Prioritise, Sort and the add-task bar. Claude only suggests; you confirm.</p>`;

  if (keyLocked) {
    return html`${about}
      <div class="key-status">
        <span class="key-hint">${keyHint}</span>
        <span class="status ok">✓ On</span>
      </div>
      <p class="hint">Set by <code>ANTHROPIC_API_KEY</code> in the server's settings.</p>`;
  }

  if (keySet && !editing) {
    return html`${about}
      <div class="key-status">
        <span class="key-hint">${keyHint}</span>
        <span class="status ok">✓ On</span>
      </div>
      <div class="row">
        <button onClick=${() => setEditing(true)}>Replace key</button>
        <button class="danger" onClick=${remove}>Remove</button>
      </div>
      ${error && html`<p class="error" role="alert">${error}</p>`}`;
  }

  return html`${about}
    <form class="stack" onSubmit=${save}>
      <label class="label" for="ai-key">Claude API key</label>
      <input
        id="ai-key"
        type="password"
        autocomplete="off"
        spellcheck="false"
        placeholder="sk-ant-…"
        value=${key}
        onInput=${(e) => setKey(e.target.value)}
        autofocus=${editing}
      />
      <p class="hint">
        Make one at <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">platform.claude.com</a>.
        It stays on your server and out of backups.
      </p>
      <div class="row">
        <button class="primary" disabled=${busy || !key.trim()}>${busy ? 'Checking…' : 'Check and save'}</button>
        ${editing && html`<button type="button" onClick=${() => setEditing(false)}>Cancel</button>`}
      </div>
      ${error && html`<p class="error" role="alert">${error}</p>`}
    </form>`;
}

function ChangePassword() {
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const ready = current && password.length >= 10 && password === again;
  const submit = async (e) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/password', { current, password });
      setDone(true);
      setCurrent('');
      setPassword('');
      setAgain('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  if (done) {
    return html`<div class="success">
      <p><strong>✓ Password changed.</strong> Your other devices will ask you to sign in again.</p>
      <p class="hint">If Claude was connected, reconnect it from "Connect Claude" above.</p>
      <button onClick=${() => setDone(false)}>OK</button>
    </div>`;
  }
  return html`<form class="stack" onSubmit=${submit}>
    <input type="text" name="username" autocomplete="username" value="laterbase" hidden />
    <label class="label" for="current-password">Current password</label>
    <input
      id="current-password"
      type="password"
      autocomplete="current-password"
      value=${current}
      onInput=${(e) => setCurrent(e.target.value)}
    />
    <${NewPasswordFields} password=${password} setPassword=${setPassword} again=${again} setAgain=${setAgain} />
    <p class="hint">Signs out your other devices and disconnects Claude.</p>
    <button class="primary" disabled=${busy || !ready}>${busy ? 'Changing…' : 'Change password'}</button>
    ${error && html`<p class="error" role="alert">${error}</p>`}
  </form>`;
}

function Tokens({ settings }) {
  const [tokens, setTokens] = useState(null);
  const [name, setName] = useState('');
  const [made, setMade] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setTokens((await api('GET', '/api/tokens')).data);
    } catch (err) {
      setError(err.message);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const create = async (e) => {
    e.preventDefault();
    setError('');
    try {
      setMade((await api('POST', '/api/tokens', { name })).data);
      setName('');
      load();
    } catch (err) {
      setError(err.message);
    }
  };
  const revoke = async (t) => {
    if (!confirm(`Revoke "${t.name}"? Anything using it will stop working.`)) return;
    await api('DELETE', `/api/tokens/${t.id}`).catch((err) => setError(err.message));
    load();
  };

  return html`<div class="stack">
    <p class="hint">
      For scripts, or Claude Code without signing in. Tokens can change tasks, not settings.
    </p>
    ${made &&
    html`<div class="new-token">
      <p><strong>Here's your new token.</strong> Copy it now: it won't be shown again.</p>
      <${CopyField} value=${made.token} label="New API token" />
      <p class="hint">To use it with Claude Code:</p>
      <${CopyField}
        value=${`claude mcp add --transport http laterbase ${settings.mcpUrl} --header "Authorization: Bearer ${made.token}"`}
        label="Claude Code command with the token"
      />
      <button onClick=${() => setMade(null)}>Done</button>
    </div>`}
    ${tokens &&
    tokens.length > 0 &&
    html`<ul class="token-list">
      ${tokens.map(
        (t) => html`<li>
          <strong>${t.name}</strong>
          <span class="when">
            ${`made ${dayFormat.format(new Date(t.createdAt))} · ${t.lastUsedAt ? `used ${dayFormat.format(new Date(t.lastUsedAt))}` : 'never used'}`}
          </span>
          <button class="danger" onClick=${() => revoke(t)}>Revoke</button>
        </li>`,
      )}
    </ul>`}
    <form class="inline-form" onSubmit=${create}>
      <input
        type="text"
        placeholder="What's it for? e.g. Backup script"
        aria-label="Token name"
        value=${name}
        onInput=${(e) => setName(e.target.value)}
      />
      <button class="primary" disabled=${!name.trim()}>Create</button>
    </form>
    ${settings.serverApiToken &&
    html`<p class="hint">There's also a token set in the server's settings (<code>LATERBASE_API_TOKEN</code>).</p>`}
    ${error && html`<p class="error" role="alert">${error}</p>`}
  </div>`;
}

// ---- Toast -----------------------------------------------------------------------

function Toast({ toast, onUndo, onDone }) {
  useEffect(() => {
    const timer = setTimeout(onDone, toast.batchId ? 8000 : 4000);
    return () => clearTimeout(timer);
  }, [toast.key]);
  return html`<div class=${`toast ${toast.error ? 'error' : ''}`} role="status">
    <span>${toast.text}</span>
    ${toast.batchId && html`<button class="link" onClick=${() => onUndo(toast.batchId)}>Undo</button>`}
  </div>`;
}

render(html`<${App} />`, document.getElementById('app'));

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
