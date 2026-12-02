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
      ${session.passwordSet
        ? html`<form onSubmit=${submit}>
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
          </form>`
        : html`<p>No password is set yet. On the server, run <code>npm run set-password</code>, then reload.</p>`}
    </main>
  `;
}

function Main({ onLogout }) {
  const [board, setBoard] = useState(null);
  const [allProjects, setAllProjects] = useState([]);
  const [error, setError] = useState('');
  const [view, setView] = useState('tasks');
  const [showFinished, setShowFinished] = usePersistentState('laterbase.showFinished', false);
  const [collapsed, setCollapsed] = usePersistentState('laterbase.collapsed', {});
  const [openTaskId, setOpenTaskId] = useState(null);
  const [openProjectId, setOpenProjectId] = useState(null);
  const [toast, setToast] = useState(null);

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
    load();
  }, [load]);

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
  const ctx = { act, allProjects, setOpenTaskId, setOpenProjectId, collapsed, setCollapsed };

  const active = board?.projects.filter((p) => p.status === 'active') ?? [];
  const deferred = board?.projects.filter((p) => p.status === 'deferred') ?? [];
  const archived = board?.projects.filter((p) => p.status === 'archived') ?? [];

  return html`
    <header class="topbar">
      <h1 class="wordmark"><span class="the">The</span><span>Laterbase<span class="dot">.</span></span></h1>
      <nav>
        <button class=${view === 'tasks' ? 'tab on' : 'tab'} onClick=${() => setView('tasks')}>Tasks</button>
        <button class=${view === 'history' ? 'tab on' : 'tab'} onClick=${() => setView('history')}>History</button>
      </nav>
    </header>

    ${view === 'history'
      ? html`<${History} act=${act} onLogout=${logout} />`
      : html`
          <main class="board">
            <${QuickAdd} projects=${active.concat(deferred)} act=${act} />
            ${error && html`<p class="error" role="alert">${error} <button class="link" onClick=${load}>Retry</button></p>`}
            ${!board
              ? !error && html`<p class="loading">Loading…</p>`
              : html`
                  <${Section}
                    id="inbox"
                    title="Inbox"
                    tasks=${board.inbox}
                    ctx=${ctx}
                    inbox
                    empty="Inbox clear."
                  />
                  ${active.map((p) => html`<${Section} key=${p.id} id=${p.id} project=${p} tasks=${p.tasks} ctx=${ctx} />`)}
                  <${NewProject} act=${act} />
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
                  <label class="toggle">
                    <input type="checkbox" checked=${showFinished} onChange=${(e) => setShowFinished(e.target.checked)} />
                    Show done tasks and archived projects
                  </label>
                `}
          </main>
        `}

    ${openTaskId !== null &&
    html`<${TaskSheet}
      taskId=${openTaskId}
      knownTask=${tasksById.get(openTaskId)}
      ctx=${ctx}
      onClose=${() => setOpenTaskId(null)}
    />`}
    ${openProjectId !== null &&
    html`<${ProjectSheet}
      project=${allProjects.find((p) => p.id === openProjectId)}
      act=${act}
      onClose=${() => setOpenProjectId(null)}
    />`}
    ${toast && html`<${Toast} toast=${toast} onUndo=${undo} onDone=${() => setToast(null)} />`}
  `;
}

// ---- Quick add ---------------------------------------------------------------

function QuickAdd({ projects, act }) {
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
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

  const submit = async (e) => {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    const result = await act('POST', '/api/quick-add', { text }, (r) => {
      const where = r.project ? r.project.name : 'Inbox';
      const extra = r.unmatchedTags.length ? ` (no project called #${r.unmatchedTags[0]})` : '';
      return `Added to ${where}${extra}`;
    });
    setBusy(false);
    if (result) setText('');
    input.current?.focus();
  };

  return html`
    <form class="quick-add" onSubmit=${submit}>
      <div class="quick-row">
        <input
          ref=${input}
          type="text"
          enterkeyhint="done"
          placeholder="Stick it on the laterbase…"
          aria-label="New task"
          value=${text}
          onInput=${(e) => setText(e.target.value)}
          onFocus=${() => setFocused(true)}
          onBlur=${() => setFocused(false)}
        />
        <button class="primary" disabled=${busy || !text.trim()} aria-label="Add task">Add</button>
      </div>
      ${focused && html`<p class="quick-hint">↵ adds it to the Inbox · #project files it</p>`}
      ${(focused || text) &&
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
    </form>
  `;
}

// ---- Board -------------------------------------------------------------------

function Section({ id, title, project, tasks, ctx, inbox, empty, defaultCollapsed }) {
  const key = String(id);
  const isCollapsed = ctx.collapsed[key] ?? !!defaultCollapsed;
  const toggle = () => ctx.setCollapsed({ ...ctx.collapsed, [key]: !isCollapsed });
  const openCount = tasks.filter((t) => t.status === 'open').length;
  const name = title ?? project.name;

  return html`
    <section class=${`section ${inbox ? 'inbox' : ''} ${project?.status ?? ''}`}>
      <div class="section-head">
        <button class="collapse" aria-expanded=${!isCollapsed} onClick=${toggle}>
          <span class="caret" aria-hidden="true">▾</span>
          <h2>${name}</h2>
          <span class="count">${openCount || ''}</span>
        </button>
        ${project &&
        html`<button class="icon" aria-label=${`${name} options`} onClick=${() => ctx.setOpenProjectId(project.id)}>
          ⋯
        </button>`}
      </div>
      ${!isCollapsed &&
      html`<ul class="tasks">
        ${tasks.length === 0 && html`<li class="empty">${empty ?? 'Nothing here.'}</li>`}
        ${tasks.map((t) => html`<${TaskRow} key=${t.id} task=${t} ctx=${ctx} inbox=${inbox} />`)}
      </ul>`}
    </section>
  `;
}

function Check({ task, act }) {
  const done = task.status === 'done';
  const toggle = () =>
    act('PATCH', `/api/tasks/${task.id}`, { status: done ? 'open' : 'done' }, done ? 'Reopened' : `Done: ${task.title}`);
  return html`<button
    class=${`check ${done ? 'done' : ''}`}
    role="checkbox"
    aria-checked=${done}
    aria-label=${done ? `Reopen ${task.title}` : `Mark ${task.title} done`}
    onClick=${toggle}
  ></button>`;
}

function TaskRow({ task, ctx, inbox, sub }) {
  const due = task.dueDate ? dueLabel(task.dueDate) : null;
  const subtasks = task.subtasks ?? [];
  const fileTo = (e) => {
    const projectId = Number(e.target.value);
    const project = ctx.allProjects.find((p) => p.id === projectId);
    ctx.act('PATCH', `/api/tasks/${task.id}`, { projectId }, `Moved to ${project?.name}`);
  };
  return html`
    <li class=${`task ${task.status} ${sub ? 'sub' : ''}`}>
      <div class="task-row">
        <${Check} task=${task} act=${ctx.act} />
        <button class="title" onClick=${() => ctx.setOpenTaskId(task.id)}>
          <span>${task.title}</span>
          ${task.status === 'deferred' && html`<span class="badge">deferred</span>`}
          ${due && html`<span class=${`badge due ${due.tone}`}>${due.text}</span>`}
          ${task.notes && html`<span class="badge" title="Has notes">✎</span>`}
        </button>
        ${inbox &&
        html`<select class="file-to" aria-label="Move to project" onChange=${fileTo} value="">
          <option value="" disabled>Move…</option>
          ${ctx.allProjects
            .filter((p) => p.status !== 'archived')
            .map((p) => html`<option value=${p.id}>${p.name}</option>`)}
        </select>`}
      </div>
      ${subtasks.length > 0 &&
      html`<ul class="subtasks">
        ${subtasks.map((s) => html`<${TaskRow} key=${s.id} task=${s} ctx=${ctx} sub />`)}
      </ul>`}
    </li>
  `;
}

function NewProject({ act }) {
  const [name, setName] = useState('');
  const [open, setOpen] = useState(false);
  if (!open) return html`<button class="link add-project" onClick=${() => setOpen(true)}>+ New project</button>`;
  const submit = async (e) => {
    e.preventDefault();
    const created = await act('POST', '/api/projects', { name }, (p) => `Created ${p.name}`);
    if (created) {
      setName('');
      setOpen(false);
    }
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
    <button type="button" class="link" onClick=${() => setOpen(false)}>Cancel</button>
  </form>`;
}

// ---- Sheets (dialogs) ----------------------------------------------------------

function Sheet({ title, onClose, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    const onCancel = (e) => {
      e.preventDefault();
      onClose();
    };
    dialog.addEventListener('cancel', onCancel);
    return () => dialog.removeEventListener('cancel', onCancel);
  }, []);
  // Clicking the backdrop (the dialog element itself, outside its content) closes it.
  const onClick = (e) => e.target === ref.current && onClose();
  return html`<dialog ref=${ref} class="sheet" onClick=${onClick} aria-label=${title}>
    <div class="sheet-body">
      <div class="sheet-head">
        <h2>${title}</h2>
        <button class="icon" aria-label="Close" onClick=${onClose}>✕</button>
      </div>
      ${children}
    </div>
  </dialog>`;
}

function TaskSheet({ taskId, knownTask, ctx, onClose }) {
  const [task, setTask] = useState(knownTask ?? null);
  const [subtasks, setSubtasks] = useState(knownTask?.subtasks ?? []);
  const [form, setForm] = useState(null);
  const [newSub, setNewSub] = useState('');

  const refresh = useCallback(async () => {
    try {
      const { data } = await api('GET', `/api/tasks/${taskId}`);
      setTask(data);
      setForm({
        title: data.title,
        notes: data.notes,
        dueDate: data.dueDate ?? '',
        projectId: data.projectId === null ? '' : String(data.projectId),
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
    form.projectId !== (task.projectId === null ? '' : String(task.projectId));

  const save = async (e) => {
    e.preventDefault();
    const patch = {};
    if (form.title !== task.title) patch.title = form.title;
    if (form.notes !== task.notes) patch.notes = form.notes;
    if (form.dueDate !== (task.dueDate ?? '')) patch.dueDate = form.dueDate || null;
    const projectId = form.projectId === '' ? null : Number(form.projectId);
    if (projectId !== task.projectId) patch.projectId = projectId;
    const saved = await ctx.act('PATCH', `/api/tasks/${task.id}`, patch, 'Saved');
    if (saved) onClose();
  };

  const setStatus = async (status, message) => {
    const saved = await ctx.act('PATCH', `/api/tasks/${task.id}`, { status }, message);
    if (saved) onClose();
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

  return html`<${Sheet} title=${parent ? 'Sub-task' : 'Task'} onClose=${onClose}>
    <form class="task-form" onSubmit=${save}>
      <label>Title <input type="text" class="title-input" required ...${field('title')} /></label>
      <label>Notes <textarea rows="3" ...${field('notes')}></textarea></label>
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
      ${parent && html`<p class="hint">Moving a sub-task to another project takes it out of its parent task.</p>`}
      <div class="actions">
        <button class="primary" disabled=${!dirty || !form.title.trim()}>Save</button>
      </div>
    </form>

    <div class="status-actions">
      ${task.status === 'open'
        ? html`
            <button onClick=${() => setStatus('done', `Done: ${task.title}`)}>✓ Done</button>
            <button onClick=${() => setStatus('deferred', 'Deferred')}>Defer</button>
            <button class="danger" onClick=${() => setStatus('dropped', 'Dropped')}>Drop</button>
          `
        : html`<span class="badge">${task.status}</span>
            <button onClick=${() => setStatus('open', 'Reopened')}>Reopen</button>`}
    </div>

    ${!parent &&
    html`<div class="subtask-editor">
      <h3>Sub-tasks</h3>
      <ul class="tasks">
        ${subtasks.map(
          (s) => html`<li class=${`task ${s.status}`}>
            <div class="task-row">
              <${Check} task=${s} act=${async (...args) => {
                await ctx.act(...args);
                refresh();
              }} />
              <button class="title" onClick=${() => ctx.setOpenTaskId(s.id)}><span>${s.title}</span></button>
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

function ProjectSheet({ project, act, onClose }) {
  const [name, setName] = useState(project?.name ?? '');
  if (!project) return null;
  const patch = async (body, message) => {
    const saved = await act('PATCH', `/api/projects/${project.id}`, body, message);
    if (saved) onClose();
  };
  return html`<${Sheet} title="Project" onClose=${onClose}>
    <form
      class="inline-form"
      onSubmit=${(e) => {
        e.preventDefault();
        patch({ name }, 'Renamed');
      }}
    >
      <input type="text" aria-label="Project name" value=${name} onInput=${(e) => setName(e.target.value)} />
      <button class="primary" disabled=${!name.trim() || name === project.name}>Rename</button>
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

// ---- History -------------------------------------------------------------------

function History({ act, onLogout }) {
  const [events, setEvents] = useState(null);
  const [connections, setConnections] = useState([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [e, c] = await Promise.all([api('GET', '/api/events?limit=200'), api('GET', '/api/connections')]);
      setEvents(e.data);
      setConnections(c.data);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  const disconnect = async (connection) => {
    if (!confirm(`Disconnect ${connection.clientName}? It will need your permission again to reconnect.`)) return;
    await act('DELETE', `/api/connections/${connection.clientId}`, undefined, `Disconnected ${connection.clientName}`);
    load();
  };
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

  return html`<main class="history">
    <h2>History</h2>
    <p class="hint">Every change, newest first, and who made it. Undo works while nothing in it has changed since.</p>
    <ol class="events">
      ${batches.map((b) => {
        const summaries = [...new Set(b.events.map((e) => e.summary))].reverse();
        return html`<li class=${b.undoneAt ? 'undone' : ''}>
          <div class="event-head">
            <span class=${`actor ${b.actor}`}>${b.actor}</span>
            <time>${timeFormat.format(new Date(b.at))}</time>
            ${b.undoneAt
              ? html`<span class="badge">undone</span>`
              : html`<button
                  class="link"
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
    </ol>

    <section class="connections">
      <h2>Connected apps</h2>
      <p class="hint">Apps like Claude that you've allowed to read and change your tasks. Their changes show above as "mcp".</p>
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
    </section>

    <button class="sign-out" onClick=${onLogout}>Sign out of this device</button>
  </main>`;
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
