const visible = node => {
  const style = getComputedStyle(node), rect = node.getBoundingClientRect();
  return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0;
};
const safeUrl = input => {
  try {
    const url = new URL(input, location.href);
    if (!/^https?:$/.test(url.protocol)) return null;
    url.username = ''; url.password = '';
    for (const key of [...url.searchParams.keys()]) if (/token|secret|password|key|auth/i.test(key)) url.searchParams.set(key, '<REDACTED>');
    return url.href;
  } catch { return null; }
};
const element = node => ({
  tag: node.tagName.toLowerCase(), id: node.id || null, role: node.getAttribute('role'),
  name: node.getAttribute('name'), label: node.getAttribute('aria-label'), text: (node.innerText || node.textContent || '').slice(0, 500),
  href: node.hasAttribute('href') ? safeUrl(node.getAttribute('href')) : null,
  type: node.getAttribute('type'), visible: visible(node), disabled: Boolean(node.disabled),
  expanded: node.getAttribute('aria-expanded'), required: node.hasAttribute('required'),
});
const base = {url: safeUrl(location.href), title: document.title, capturedAt: new Date().toISOString(), readyState: document.readyState};
const selectors = {links: 'a[href]', controls: 'button,input:not([type=password]):not([type=hidden]),textarea,select,[role=button]', dialogs: '[role=dialog],dialog,[aria-modal=true]'};
if (probe.kind === 'page') {
  const body = document.body?.cloneNode(true);
  body?.querySelectorAll('script,style,noscript,input[type=password],input[type=hidden]').forEach(node => node.remove());
  body?.querySelectorAll('input,textarea').forEach(node => {node.removeAttribute('value');node.textContent = '';});
  body?.querySelectorAll('*').forEach(node => {
    for (const attribute of [...node.attributes]) if (/token|secret|password|authorization|cookie/i.test(attribute.name)) node.removeAttribute(attribute.name);
    for (const attribute of ['href','src','action']) if (node.hasAttribute(attribute)) node.setAttribute(attribute, safeUrl(node.getAttribute(attribute)) || '');
  });
  return {...base, html: body?.outerHTML.slice(0, 60000) || '', text: body?.textContent.slice(0, 12000) || ''};
}
const selector = probe.kind === 'element' ? probe.selector : selectors[probe.kind];
const nodes = [...document.querySelectorAll(selector)];
return {...base, selector, count: nodes.length, elements: nodes.slice(0, probe.kind === 'element' ? 20 : 60).map(element), truncated: nodes.length > (probe.kind === 'element' ? 20 : 60)};
