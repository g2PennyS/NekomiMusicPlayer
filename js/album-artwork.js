// Blob and data URLs are already drawable. A sidecar lives on a separate
// origin and must first be decoded to an exportable local preview.
export async function canvasArtwork(url) {
  if (!url) return '';
  if (url.startsWith('anp-art://local/')) {
    try { return (await window.anp.sleevePreview(url)) || ''; } catch { return ''; }
  }
  return /^(blob:|data:image\/)/i.test(url) ? url : '';
}

// One artwork path for browsing and playback. Browsing never starts music or a web search.
export function createArtworkResolver(lib, getBridge, fetched) {
  const sidecars = new Map();
  const pending = new Map();
  const src = value => !value ? '' : /^(data|blob|https?|anp-art):/i.test(value) ? value : getBridge()?.artUrl?.(value) || '';
  const peek = track => track ? src(lib.coverOf(track.id)) || lib._coverUrls.get(track.id) || sidecars.get(track.path) || fetched(track) || '' : '';
  async function resolve(track) {
    if (!track) return '';
    const own = src(lib.coverOf(track.id));
    if (own) return own;
    if (pending.has(track.path)) return pending.get(track.path);
    const request = (async () => {
      const embedded = track.hasCover ? await lib.coverUrl(track) : '';
      if (embedded) return embedded;
      if (sidecars.has(track.path)) return sidecars.get(track.path) || fetched(track) || '';
      const bridge = getBridge();
      try {
        const file = await bridge?.findSidecarCover?.(track.path);
        const url = src(file);
        // Successful lookups are reusable. Misses may change when artwork is added later.
        if (url) sidecars.set(track.path, url);
        return url || fetched(track) || '';
      } catch { return fetched(track) || ''; }
    })();
    pending.set(track.path, request);
    try { return await request; } finally { if (pending.get(track.path) === request) pending.delete(track.path); }
  }
  return { peek, resolve };
}

// A virtual list rewrites its window on scroll. Keep one bounded pool across those
// rewrites, drop the old backlog, and never start a directory search for each row.
export function createThumbnailObserver(lib, artwork) {
  let active = 0;
  const pending = new Set();
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting && target.isConnected) pending.add(target);
      else pending.delete(target);
    }
    pump();
  }, { rootMargin: '90px 0px' });

  function show(el, url) {
    if (!el.isConnected || !url || el.firstElementChild?.src === url) return;
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    img.loading = 'lazy';
    img.onerror = () => img.remove();
    img.src = url;
    el.replaceChildren(img);
  }

  function pump() {
    while (active < 3 && pending.size) {
      const el = pending.values().next().value;
      pending.delete(el);
      observer.unobserve(el);
      if (!el.isConnected) continue;
      const t = lib.get(el.dataset.thumb);
      if (!t) continue;
      const cached = artwork.peek(t);
      if (cached) { show(el, cached); continue; }
      if (!t.hasCover) continue;
      active++;
      lib.coverUrl(t).then(() => show(el, artwork.peek(t)))
        .catch(e => console.warn('[track-artwork]', e))
        .finally(() => { active--; pump(); });
    }
  }

  function clear() {
    observer.disconnect();
    pending.clear();
  }

  function watch(root) {
    clear();
    for (const el of root.querySelectorAll('[data-thumb]')) {
      const t = lib.get(el.dataset.thumb);
      const url = artwork.peek(t);
      if (url) show(el, url);
      else if (t?.hasCover) observer.observe(el);
    }
  }

  function update(id, url) {
    for (const el of document.querySelectorAll(`[data-thumb="${CSS.escape(id)}"]`)) {
      if (url) show(el, url);
      else { el.replaceChildren(); observer.observe(el); }
    }
  }
  return { clear, watch, update };
}

// Limit disk work to the visible cards; disconnected cards cannot overwrite a new view.
export function observeAlbumArtwork(root, albums, artwork) {
  const byKey = new Map(albums.map(a => [a.key, a]));
  let stopped = false, running = 0;
  const queue = [];
  const pump = () => {
    while (!stopped && running < 4 && queue.length) {
      const card = queue.shift();
      if (!card.isConnected) continue;
      running++;
      (async () => {
        const album = byKey.get(card.dataset.albumArt);
        if (!album) return;
        const tracks = [...album.tracks].sort((a,b) => Number(b.id === album.cover) - Number(a.id === album.cover));
        for (const track of tracks) {
          if (stopped || !card.isConnected) return;
          const url = await artwork.resolve(track);
          if (!url) continue;
          if (stopped || !card.isConnected) return;
          const old = card.querySelector('[data-cover-need]');
          if (old) {
            const img = document.createElement('img');
            img.alt = ''; img.src = url; img.dataset.cover = track.id;
            old.replaceWith(img);
          }
          return;
        }
      })().catch(e => console.warn('[album-artwork]', e)).finally(() => { running--; pump(); });
    }
  };
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      observer.unobserve(entry.target); queue.push(entry.target);
    }
    pump();
  }, { root, rootMargin: '180px' });
  for (const card of root.querySelectorAll('[data-album-art]')) observer.observe(card);
  return () => { stopped = true; queue.length = 0; observer.disconnect(); };
}
