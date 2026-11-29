/**
 * Page → text, in the page — #298.
 *
 * Ollama-first (2026-11-28) means the model reading the page is usually a
 * text-only open model, so the page is rendered to plain reading-order text
 * with each interactive element inlined as `[12 link "Pricing"]`. Elements get
 * a `data-zora-ref` attribute so a later click finds the same node, and their
 * attributes are returned for classify.ts to judge.
 *
 * This function is serialised and run inside the page by `page.evaluate`, so it
 * must be self-contained: no imports, no closures over module scope.
 */

import type { BrowserElementMeta } from './classify.js';

export interface SnapshotResult {
  text: string;
  elements: BrowserElementMeta[];
  truncated: boolean;
}

export interface SnapshotArgs {
  maxChars: number;
  maxElements: number;
  /** When set, re-read only this ref's attributes (for the pre-click check). */
  onlyRef?: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export function snapshotInPage(args: SnapshotArgs): SnapshotResult {
  const doc: any = (globalThis as any).document;
  const win: any = globalThis as any;
  const INTERACTIVE_ROLES = ['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'switch', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem'];
  const SKIP = ['script', 'style', 'noscript', 'template', 'head', 'iframe', 'object', 'embed', 'canvas', 'video', 'audio'];
  const BLOCK = ['address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
    'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section',
    'table', 'tr', 'ul', 'br', 'details', 'summary', 'caption'];

  const squash = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim();

  const visible = (el: any): boolean => {
    const s = win.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    return s.display === 'contents' || el.getClientRects().length > 0;
  };

  const isInteractive = (el: any, tag: string): boolean => {
    if (el.disabled) return false;
    if (tag === 'a') return el.hasAttribute('href');
    if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary') return true;
    if (tag === 'input') return (el.getAttribute('type') ?? '').toLowerCase() !== 'hidden';
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return true;
    const role = (el.getAttribute('role') ?? '').toLowerCase();
    return INTERACTIVE_ROLES.includes(role);
  };

  const labelOf = (el: any, tag: string): string => {
    const aria = el.getAttribute('aria-label');
    if (aria) return squash(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id: string) => doc.getElementById(id)?.innerText ?? '').join(' ');
      if (squash(t)) return squash(t);
    }
    if (tag === 'input') {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (['submit', 'button', 'reset', 'image'].includes(type)) return squash(el.value || el.alt || type);
      const lab = el.labels && el.labels[0] ? el.labels[0].innerText : '';
      return squash(lab || el.placeholder || el.name || el.title || '');
    }
    if (tag === 'select' || tag === 'textarea') {
      const lab = el.labels && el.labels[0] ? el.labels[0].innerText : '';
      return squash(lab || el.getAttribute('placeholder') || el.name || el.title || '');
    }
    const text = squash(el.innerText);
    if (text) return text;
    const img = el.querySelector('img[alt]');
    return squash(el.title || (img ? img.getAttribute('alt') : '') || '');
  };

  const metaOf = (el: any, tag: string, ref: number): BrowserElementMeta => {
    const role = (el.getAttribute('role') ?? '').toLowerCase() || undefined;
    const typeAttr = el.getAttribute('type');
    const form = el.form ?? el.closest('form');
    const meta: BrowserElementMeta = { ref, tag, label: labelOf(el, tag).slice(0, 200) };
    if (role) meta.role = role;
    if (typeAttr) meta.type = typeAttr.toLowerCase();
    else if (tag === 'input') meta.type = 'text';
    if (tag === 'a') { meta.href = String(el.href ?? ''); if (el.hasAttribute('download')) meta.download = true; }
    if (form) {
      meta.inForm = true;
      const m = (el.getAttribute('formmethod') ?? form.getAttribute('method') ?? '').toLowerCase();
      if (m) meta.formMethod = m;
      const action = String(form.getAttribute('action') ?? '');
      if ((form.getAttribute('role') ?? '').toLowerCase() === 'search' || form.closest('[role=search]')
        || form.querySelector('input[type=search]') || /(^|\/)search\b/i.test(action)) {
        meta.formIsSearch = true;
      }
    }
    const ac = el.getAttribute('autocomplete'); if (ac) meta.autocomplete = ac.toLowerCase();
    if (el.name) meta.name = String(el.name);
    if (el.id) meta.id = String(el.id);
    const ph = el.getAttribute('placeholder'); if (ph) meta.placeholder = squash(ph).slice(0, 100);
    if (el.hasAttribute('aria-expanded')) meta.ariaExpanded = true;
    const pop = el.getAttribute('aria-haspopup'); if (pop && pop !== 'false') meta.ariaHasPopup = true;
    if (el.isContentEditable) meta.contentEditable = true;
    return meta;
  };

  const kindOf = (m: BrowserElementMeta): string => {
    if (m.tag === 'a') return 'link';
    if (m.tag === 'select') return 'select';
    if (m.tag === 'textarea' || m.contentEditable) return 'textbox';
    if (m.tag === 'input') {
      if (['submit', 'button', 'reset', 'image'].includes(m.type ?? '')) return 'button';
      return m.type === 'text' || !m.type ? 'field' : `${m.type} field`;
    }
    return m.role ?? 'button';
  };

  if (args.onlyRef !== undefined) {
    const el = doc.querySelector(`[data-zora-ref="${args.onlyRef}"]`);
    if (!el) return { text: '', elements: [], truncated: false };
    return { text: '', elements: [metaOf(el, el.tagName.toLowerCase(), args.onlyRef)], truncated: false };
  }

  doc.querySelectorAll('[data-zora-ref]').forEach((e: any) => e.removeAttribute('data-zora-ref'));
  const out: string[] = [];
  const elements: BrowserElementMeta[] = [];
  let len = 0;
  let truncated = false;
  const push = (s: string) => {
    if (len >= args.maxChars) { truncated = true; return; }
    out.push(s);
    len += s.length;
  };

  const walk = (node: any): void => {
    if (len >= args.maxChars) { truncated = true; return; }
    if (node.nodeType === 3) {
      const t = String(node.textContent ?? '').replace(/\s+/g, ' ');
      if (t.trim()) push(t);
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      const el = node;
      const tag = String(el.tagName).toLowerCase();
      if (SKIP.includes(tag)) return;
      if (!visible(el)) return;
      if (tag === 'img') {
        const alt = squash(el.getAttribute('alt'));
        if (alt) push(` [image: ${alt.slice(0, 100)}] `);
        return;
      }
      if (isInteractive(el, tag) && elements.length < args.maxElements) {
        const ref = elements.length + 1;
        el.setAttribute('data-zora-ref', String(ref));
        const m = metaOf(el, tag, ref);
        elements.push(m);
        let extra = '';
        if (m.href) { try { const u = new win.URL(m.href); extra = ` → ${u.host}${u.pathname.length > 1 ? u.pathname.slice(0, 60) : ''}`; } catch { /* ignore */ } }
        if (tag === 'input' || tag === 'textarea') {
          const v = squash(el.value);
          if (m.type === 'password') extra += v ? ' (filled)' : '';
          else if (m.type === 'checkbox' || m.type === 'radio') extra += el.checked ? ' (checked)' : ' (unchecked)';
          else if (v) extra += ` = "${v.slice(0, 60)}"`;
        }
        if (tag === 'select') {
          const opts = Array.from(el.options as ArrayLike<any>).slice(0, 15).map((o: any) => squash(o.text)).filter(Boolean);
          extra += ` options: ${opts.join(' | ')}`;
        }
        push(` [${ref} ${kindOf(m)} "${m.label.slice(0, 80)}"${extra}] `);
        // A link or button's text is its label; a container role (a menu
        // item wrapping a list, say) still shows what is inside.
        if (tag !== 'details' && !(m.role && ['tab', 'treeitem'].includes(m.role))) return;
      }
      const block = BLOCK.includes(tag);
      if (block) push('\n');
      if (/^h[1-6]$/.test(tag)) push('#'.repeat(Number(tag[1])) + ' ');
      if (tag === 'li') push('- ');
      if (tag === 'td' || tag === 'th') push(' | ');
      for (const child of Array.from(el.childNodes as ArrayLike<any>)) walk(child);
      if (el.shadowRoot) walk(el.shadowRoot);
      if (block) push('\n');
      return;
    }
    for (const child of Array.from(node.childNodes as ArrayLike<any>)) walk(child);
  };

  if (doc.body) walk(doc.body);
  const text = out.join('')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, elements, truncated };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * The expression handed to `page.evaluate`. Built from the function's source
 * rather than passing the function: bundlers that keep function names (tsx,
 * vitest's esbuild) wrap inner functions in a `__name()` helper that does not
 * exist inside the page, so the shim defines it.
 */
export function snapshotScript(args: SnapshotArgs): string {
  return `(() => { const __name = (f) => f; return (${snapshotInPage.toString()})(${JSON.stringify(args)}); })()`;
}
