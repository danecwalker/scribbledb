<script lang="ts">
  import { untrack } from 'svelte';
  import { page } from '$app/stores';
  import { invalidateAll } from '$app/navigation';
  import Editor from '$lib/components/Editor.svelte';
  import Diagram from '$lib/components/Diagram.svelte';
  import ErrorBar from '$lib/components/ErrorBar.svelte';
  import Sidebar from '$lib/components/Sidebar.svelte';
  import { parseDBML, type ParseError } from '$lib/dbml/parser';
  import { computeLayout, type LayoutResult, type LayoutDirection } from '$lib/dbml/layout';
  import type { Diagnostic } from '@codemirror/lint';
  import type { Project } from '$lib/types';

  const DEFAULT_DBML = `Table customers {
  id integer [pk, increment]
  email varchar(255) [unique, not null]
  name varchar(255) [not null]
  phone varchar(50)
  created_at timestamp [default: \`now()\`]

  Note: 'Registered customers'
}

Table products {
  id integer [pk, increment]
  name varchar(255) [not null]
  description text
  price decimal(10,2) [not null]
  sku varchar(100) [unique, not null, note: 'Stock keeping unit']
  category_id integer [not null]
  stock integer [default: 0]
  created_at timestamp [default: \`now()\`]

  Note: 'Product catalog'
}

Table categories {
  id integer [pk, increment]
  name varchar(100) [unique, not null]
  parent_id integer [note: 'Self-referencing for subcategories']
}

Table orders {
  id integer [pk, increment]
  customer_id integer [not null]
  status varchar [default: 'pending', note: 'pending, paid, shipped, delivered, cancelled']
  total decimal(10,2) [not null]
  shipping_address text [not null]
  placed_at timestamp [default: \`now()\`]

  Note: 'Customer orders'
}

Table order_items {
  id integer [pk, increment]
  order_id integer [not null]
  product_id integer [not null]
  quantity integer [not null, default: 1]
  unit_price decimal(10,2) [not null]

  Note: 'Line items within an order'
}

Table payments {
  id integer [pk, increment]
  order_id integer [not null]
  method varchar [not null, note: 'card, paypal, bank_transfer']
  amount decimal(10,2) [not null]
  status varchar [default: 'pending', note: 'pending, completed, refunded']
  paid_at timestamp

  Note: 'Payment transactions'
}

Table reviews {
  id integer [pk, increment]
  product_id integer [not null]
  customer_id integer [not null]
  rating integer [not null, note: '1-5 stars']
  body text
  created_at timestamp [default: \`now()\`]
}

Ref: products.category_id > categories.id
Ref: categories.parent_id > categories.id
Ref: orders.customer_id > customers.id
Ref: order_items.order_id > orders.id
Ref: order_items.product_id > products.id
Ref: payments.order_id > orders.id
Ref: reviews.product_id > products.id
Ref: reviews.customer_id > customers.id
`;

  let projects: Project[] = $state([]);
  let activeProjectId: string | null = $state(null);
  let source = $state('');
  let direction: LayoutDirection = $state('RIGHT');
  let layout: LayoutResult | null = $state(null);
  let parseErrors: ParseError[] = $state([]);
  let diagnostics: Diagnostic[] = $state([]);
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let showLimitPrompt = $state(false);
  let showImportPrompt = $state(false);
  let showPushModal = $state(false);
  let apiToken: string | null = $state(null);
  let generatingToken = $state(false);
  let confirmRegenerate = $state(false);
  let localProjectsToImport: { id: string; name: string; source: string }[] = [];

  let fileInput: HTMLInputElement;

  // --- Initialize from server data on mount ---

  $effect(() => {
    untrack(() => {
      const data = $page.data;
      if (!data.projects) return;

      projects = data.projects as Project[];

      if (projects.length > 0) {
        activeProjectId = projects[0].id;
        source = projects[0].source;
      } else {
        // No server projects — check localStorage for data to import
        try {
          const raw = localStorage.getItem('scribbledb-projects');
          if (raw) {
            const local = JSON.parse(raw);
            if (Array.isArray(local) && local.length > 0) {
              localProjectsToImport = local;
              showImportPrompt = true;
              return; // wait for user decision
            }
          }
        } catch {}
      }

      runLayout();
    });
  });

  // --- Server-backed Project CRUD ---

  async function createProject() {
    const res = await fetch('?/create', {
      method: 'POST',
      body: new FormData(),
      headers: { 'x-sveltekit-action': 'true' },
    });
    const result = await res.json();

    if (result.type === 'success') {
      await invalidateAll();
      const data = $page.data;
      projects = (data.projects as Project[]) ?? [];
      const newest = projects[0];
      if (newest) {
        activeProjectId = newest.id;
        source = newest.source;
        runLayout();
      }
    } else if (result.type === 'failure' && result.data?.error) {
      showLimitPrompt = true;
    }
  }

  function selectProject(id: string) {
    if (id === activeProjectId) return;
    flushPendingSave();
    activeProjectId = id;
    const project = projects.find((p) => p.id === id);
    if (project) {
      source = project.source;
      runLayout();
    }
  }

  async function importLocalProjects() {
    for (const lp of localProjectsToImport) {
      const createForm = new FormData();
      const res = await fetch('?/create', {
        method: 'POST',
        body: createForm,
        headers: { 'x-sveltekit-action': 'true' },
      });
      const result = await res.json();
      if (result.type === 'success') {
        await invalidateAll();
        const newest = ($page.data.projects as Project[])?.[0];
        if (newest) {
          const updateForm = new FormData();
          updateForm.set('id', newest.id);
          updateForm.set('name', lp.name || 'Imported');
          updateForm.set('source', lp.source || '');
          await fetch('?/update', {
            method: 'POST',
            body: updateForm,
            headers: { 'x-sveltekit-action': 'true' },
          });
        }
      }
    }
    localStorage.removeItem('scribbledb-projects');
    localStorage.removeItem('scribbledb-active-project');
    showImportPrompt = false;
    await invalidateAll();
    projects = ($page.data.projects as Project[]) ?? [];
    if (projects.length > 0) {
      activeProjectId = projects[0].id;
      source = projects[0].source;
    }
    runLayout();
  }

  function skipImport() {
    showImportPrompt = false;
    localProjectsToImport = [];
    // Create a default project for the new user
    createProject();
  }

  async function deleteProject(id: string) {
    if (projects.length <= 1) return;
    const form = new FormData();
    form.set('id', id);
    await fetch('?/delete', {
      method: 'POST',
      body: form,
      headers: { 'x-sveltekit-action': 'true' },
    });

    await invalidateAll();
    const data = $page.data;
    projects = (data.projects as Project[]) ?? [];
    if (id === activeProjectId && projects.length > 0) {
      activeProjectId = projects[0].id;
      source = projects[0].source;
      runLayout();
    }
  }

  async function renameProject(id: string, name: string) {
    // Update local state immediately for responsiveness
    projects = projects.map((p) => (p.id === id ? { ...p, name } : p));

    const form = new FormData();
    form.set('id', id);
    form.set('name', name);
    await fetch('?/update', {
      method: 'POST',
      body: form,
      headers: { 'x-sveltekit-action': 'true' },
    });
  }

  // --- File import ---

  function importFile() {
    fileInput.click();
  }

  function handleFileSelect(e: Event) {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = reader.result as string;
      source = text;
      runLayout();
    };
    reader.readAsText(file);
    (e.target as HTMLInputElement).value = '';
  }

  // --- Remote Push API token management ---

  async function handleGenerateToken() {
    generatingToken = true;
    try {
      const res = await fetch('?/generateToken', {
        method: 'POST',
        body: new FormData(),
        headers: { 'x-sveltekit-action': 'true' },
      });
      const result = await res.json();
      if (result.type === 'success' && result.data?.token) {
        apiToken = result.data.token;
        await invalidateAll();
      }
    } finally {
      generatingToken = false;
    }
  }

  async function handleRegenerateToken() {
    generatingToken = true;
    confirmRegenerate = false;
    try {
      const res = await fetch('?/regenerateToken', {
        method: 'POST',
        body: new FormData(),
        headers: { 'x-sveltekit-action': 'true' },
      });
      const result = await res.json();
      if (result.type === 'success' && result.data?.token) {
        apiToken = result.data.token;
        await invalidateAll();
      }
    } finally {
      generatingToken = false;
    }
  }

  function closePushModal() {
    showPushModal = false;
    apiToken = null;
    confirmRegenerate = false;
  }

  async function copyToClipboard(text: string) {
    await navigator.clipboard.writeText(text);
  }

  // --- Resizable split pane ---

  const SIDEBAR_WIDTH = 220;
  let panelWidth = $state(45);
  let isDragging = $state(false);
  let editorCollapsed = $state(false);

  function onDividerMouseDown(e: MouseEvent) {
    e.preventDefault();
    isDragging = true;

    const onMouseMove = (e: MouseEvent) => {
      const remainingWidth = window.innerWidth - SIDEBAR_WIDTH;
      if (remainingWidth <= 0) return;
      const pct = ((e.clientX - SIDEBAR_WIDTH) / remainingWidth) * 100;
      panelWidth = Math.max(20, Math.min(80, pct));
    };

    const onMouseUp = () => {
      isDragging = false;
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }

  // --- Source change + auto-save ---

  let pendingSave: { projectId: string; source: string } | null = null;

  function flushPendingSave() {
    if (saveTimer && pendingSave) {
      clearTimeout(saveTimer);
      saveTimer = undefined;
      const { projectId, source: src } = pendingSave;
      pendingSave = null;
      const form = new FormData();
      form.set('id', projectId);
      form.set('source', src);
      fetch('?/update', {
        method: 'POST',
        body: form,
        headers: { 'x-sveltekit-action': 'true' },
      });
    }
  }

  function handleSourceChange(newSource: string) {
    const projectId = activeProjectId; // capture before timeout

    // Update local state immediately
    if (projectId) {
      projects = projects.map((p) =>
        p.id === projectId ? { ...p, source: newSource } : p
      );
    }

    // Debounced server save
    clearTimeout(saveTimer);
    pendingSave = projectId ? { projectId, source: newSource } : null;
    saveTimer = setTimeout(() => {
      if (pendingSave) {
        const { projectId: pid, source: src } = pendingSave;
        pendingSave = null;
        const form = new FormData();
        form.set('id', pid);
        form.set('source', src);
        fetch('?/update', {
          method: 'POST',
          body: form,
          headers: { 'x-sveltekit-action': 'true' },
        }).catch(() => {
          // TODO: show save error indicator
          console.error('Failed to save project');
        });
      }
    }, 1000);

    // Debounced parse
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      parseSource(newSource);
    }, 300);
  }

  // --- Parsing (runs on every source change) ---

  let lastParsedSchema: import('$lib/dbml/parser').ParsedSchema | null = null;

  async function parseSource(dbml: string) {
    const result = await parseDBML(dbml);

    if (result.ok) {
      parseErrors = [];
      diagnostics = [];
      lastParsedSchema = result.schema;
    } else {
      parseErrors = result.errors;
      diagnostics = result.errors.map((err) => {
        const lines = dbml.split('\n');
        let offset = 0;
        for (let i = 0; i < err.line - 1 && i < lines.length; i++) {
          offset += lines[i].length + 1;
        }
        offset += Math.max(0, err.column - 1);

        return {
          from: offset,
          to: Math.min(offset + 1, dbml.length),
          severity: err.severity === 'warning' ? 'warning' : 'error',
          message: err.message,
        } satisfies Diagnostic;
      });
    }
  }

  // --- Share helpers ---

  async function shareDiagram() {
    if (!activeProjectId) return;
    const url = `${window.location.origin}/share/${activeProjectId}`;
    await navigator.clipboard.writeText(url);
  }

  // --- Layout (runs on button click) ---

  async function runLayout() {
    parseSource(source);
    if (!lastParsedSchema) return;
    try {
      layout = await computeLayout(lastParsedSchema, direction);
    } catch (e) {
      console.error('Layout error:', e);
    }
  }
</script>

<svelte:head>
  <title>ScribbleDB</title>
</svelte:head>

<input
  bind:this={fileInput}
  type="file"
  accept=".dbml"
  class="hidden"
  onchange={handleFileSelect}
/>

<div class="relative flex h-screen w-screen" class:select-none={isDragging}>
  <!-- Sidebar -->
  <Sidebar
    {projects}
    activeId={activeProjectId}
    projectLimit={($page.data.projectLimit as number) ?? 3}
    oncreate={createProject}
    onselect={selectProject}
    ondelete={deleteProject}
    onrename={renameProject}
  />

  <!-- Main content area (editor + divider + diagram) -->
  <div class="flex flex-1 min-w-0">
    {#if !editorCollapsed}
      <!-- Left: Editor panel -->
      <div class="flex flex-col overflow-hidden" style="width: {panelWidth}%">
        <div class="flex items-center gap-2 bg-[#181825] px-3 py-1.5 border-b border-[#313244]">
          <button
            onclick={importFile}
            class="rounded bg-[#313244] px-3 py-1 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors"
          >
            Import .dbml
          </button>
          <button
            onclick={() => showPushModal = true}
            class="rounded bg-[#313244] px-3 py-1 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors"
          >
            Remote Push
          </button>
          <select
            bind:value={direction}
            onchange={() => runLayout()}
            class="rounded bg-[#313244] px-2 py-1 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors border-none outline-none cursor-pointer"
          >
            <option value="RIGHT">Left → Right</option>
            <option value="LEFT">Right → Left</option>
            <option value="DOWN">Top → Bottom</option>
            <option value="UP">Bottom → Top</option>
          </select>
          <div class="flex-1"></div>
          <button
            onclick={() => editorCollapsed = true}
            class="rounded bg-[#313244] px-2 py-1 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors"
            title="Collapse editor"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path d="M9 3L5 7l4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </button>
        </div>
        <div class="flex-1 overflow-hidden">
          <Editor bind:value={source} {diagnostics} onchange={handleSourceChange} />
        </div>
        <ErrorBar errors={parseErrors} />
      </div>

      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <!-- Drag handle -->
      <div
        class="w-1 cursor-col-resize bg-[#313244] hover:bg-[#585b70] transition-colors flex-shrink-0"
        onmousedown={onDividerMouseDown}
        role="separator"
        aria-orientation="vertical"
      ></div>
    {/if}

    <!-- Right: Diagram panel -->
    <div class="flex-1 overflow-hidden relative">
      {#if editorCollapsed}
        <button
          onclick={() => editorCollapsed = false}
          class="absolute top-2 left-2 z-10 rounded bg-[#313244] px-2 py-1 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors"
          title="Expand editor"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path d="M5 3l4 4-4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      {/if}
      <Diagram {layout} {source} hasErrors={parseErrors.length > 0} onlayout={runLayout} onshare={shareDiagram} projectId={activeProjectId} />
    </div>
  </div>

  {#if showImportPrompt}
    <div class="absolute inset-0 z-50 flex items-center justify-center bg-black/50">
      <div class="rounded-lg bg-[#181825] p-6 border border-[#313244] max-w-sm">
        <h2 class="text-lg font-semibold text-[#cdd6f4] mb-2">Import local projects?</h2>
        <p class="text-sm text-[#a6adc8] mb-4">
          Found {localProjectsToImport.length} project{localProjectsToImport.length === 1 ? '' : 's'} saved in this browser. Import them to your account?
        </p>
        <div class="flex gap-3 justify-end">
          <button
            onclick={skipImport}
            class="rounded border border-[#313244] px-4 py-2 text-sm text-[#cdd6f4] hover:bg-[#313244]"
          >
            Skip
          </button>
          <button
            onclick={importLocalProjects}
            class="rounded bg-[#89b4fa] px-4 py-2 text-sm font-medium text-[#1e1e2e] hover:bg-[#74c7ec]"
          >
            Import
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if showLimitPrompt}
    <div class="absolute inset-0 z-50 flex items-center justify-center bg-black/50">
      <div class="rounded-lg bg-[#181825] p-6 border border-[#313244] max-w-sm text-center">
        <h2 class="text-lg font-semibold text-[#cdd6f4] mb-2">Project limit reached</h2>
        <p class="text-sm text-[#a6adc8] mb-4">
          You can have up to {($page.data.projectLimit as number) ?? 3} projects. Delete an existing project to create a new one.
        </p>
        <button
          onclick={() => showLimitPrompt = false}
          class="rounded bg-[#313244] px-4 py-2 text-sm text-[#cdd6f4] hover:bg-[#45475a]"
        >
          OK
        </button>
      </div>
    </div>
  {/if}

  {#if showPushModal}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="absolute inset-0 z-50 flex items-center justify-center bg-black/50" onclick={(e) => { if (e.target === e.currentTarget) closePushModal(); }}>
      <div class="rounded-lg bg-[#181825] p-6 border border-[#313244] max-w-lg w-full mx-4">
        <div class="flex items-center justify-between mb-4">
          <h2 class="text-lg font-semibold text-[#cdd6f4]">Remote Push API</h2>
          <button onclick={closePushModal} class="text-[#6c7086] hover:text-[#cdd6f4] transition-colors">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
            </svg>
          </button>
        </div>

        <p class="text-sm text-[#a6adc8] mb-4">Push DBML to your projects from external tools like Claude.</p>

        {#if !($page.data.hasApiToken) && !apiToken}
          <!-- No token yet -->
          <button
            onclick={handleGenerateToken}
            disabled={generatingToken}
            class="rounded bg-[#89b4fa] px-4 py-2 text-sm font-medium text-[#1e1e2e] hover:bg-[#74c7ec] disabled:opacity-50"
          >
            {generatingToken ? 'Generating...' : 'Generate Token'}
          </button>
        {:else}
          <!-- Endpoint -->
          <div class="mb-3">
            <label class="block text-xs text-[#6c7086] mb-1">Endpoint</label>
            <div class="flex items-center gap-2">
              <code class="flex-1 block rounded bg-[#11111b] px-3 py-2 text-xs text-[#cdd6f4] font-mono overflow-x-auto">{window.location.origin}/api/push</code>
              <button onclick={() => copyToClipboard(`${window.location.origin}/api/push`)} class="rounded bg-[#313244] px-2 py-2 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors shrink-0">Copy</button>
            </div>
          </div>

          <!-- Token -->
          <div class="mb-3">
            <label class="block text-xs text-[#6c7086] mb-1">Token</label>
            {#if apiToken}
              <div class="flex items-center gap-2">
                <code class="flex-1 block rounded bg-[#11111b] px-3 py-2 text-xs text-[#cdd6f4] font-mono break-all">{apiToken}</code>
                <button onclick={() => copyToClipboard(apiToken!)} class="rounded bg-[#313244] px-2 py-2 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors shrink-0">Copy</button>
              </div>
              <p class="text-xs text-[#f38ba8] mt-1">Copy this now — it won't be shown again.</p>
            {:else}
              <div class="flex items-center gap-2">
                <code class="flex-1 block rounded bg-[#11111b] px-3 py-2 text-xs text-[#6c7086] font-mono">••••••••••••••••••••••••••••••••</code>
              </div>
            {/if}
          </div>

          <!-- Project list -->
          <div class="mb-3">
            <label class="block text-xs text-[#6c7086] mb-1">Your Projects</label>
            <div class="rounded bg-[#11111b] px-3 py-2 text-xs text-[#cdd6f4] font-mono max-h-24 overflow-y-auto">
              {#each projects as project}
                <div class="flex justify-between py-0.5">
                  <span class="text-[#a6adc8]">{project.name}</span>
                  <button onclick={() => copyToClipboard(project.id)} class="text-[#6c7086] hover:text-[#cdd6f4] transition-colors">{project.id}</button>
                </div>
              {/each}
            </div>
          </div>

          <!-- Example curl -->
          <div class="mb-4">
            <label class="block text-xs text-[#6c7086] mb-1">Example Request</label>
            <pre class="rounded bg-[#11111b] px-3 py-2 text-xs text-[#cdd6f4] font-mono overflow-x-auto whitespace-pre-wrap">curl -X POST {window.location.origin}/api/push \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{JSON.stringify({ source: "Table users { id integer [pk] }" }, null, 2)}'</pre>
          </div>

          <!-- Regenerate -->
          {#if !confirmRegenerate}
            <button
              onclick={() => confirmRegenerate = true}
              class="rounded border border-[#313244] px-3 py-1.5 text-xs text-[#cdd6f4] hover:bg-[#313244] transition-colors"
            >
              Regenerate Token
            </button>
          {:else}
            <div class="flex items-center gap-2">
              <span class="text-xs text-[#f38ba8]">This will invalidate the current token.</span>
              <button
                onclick={handleRegenerateToken}
                disabled={generatingToken}
                class="rounded bg-[#f38ba8] px-3 py-1.5 text-xs font-medium text-[#1e1e2e] hover:bg-[#eba0ac] disabled:opacity-50"
              >
                Confirm
              </button>
              <button
                onclick={() => confirmRegenerate = false}
                class="rounded border border-[#313244] px-3 py-1.5 text-xs text-[#cdd6f4] hover:bg-[#313244]"
              >
                Cancel
              </button>
            </div>
          {/if}
        {/if}
      </div>
    </div>
  {/if}
</div>
