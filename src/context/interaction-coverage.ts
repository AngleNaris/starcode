export interface InteractionState {
  kind?: unknown;
  actions?: unknown;
}

export function hasTrigger(actions: unknown): boolean {
  return (
    Array.isArray(actions) &&
    actions.some((a) => {
      if (a?.type === 'key') return typeof a.key === 'string' && !!a.key.trim();
      if (a?.type === 'wheel')
        return [a.dx, a.dy].some(
          (n) => typeof n === 'number' && Number.isFinite(n) && n !== 0,
        );
      return (
        ['click', 'fill', 'hover', 'drag'].includes(a?.type) &&
        typeof a.selector === 'string' &&
        !!a.selector.trim()
      );
    })
  );
}

export function assertInteractionKind(state: InteractionState): void {
  if (
    state.kind !== undefined &&
    !(
      (state.kind === 'initial' && !hasTrigger(state.actions)) ||
      (state.kind === 'interaction' && hasTrigger(state.actions))
    )
  )
    throw new Error(
      'STARCODE_INTERACTION_KIND_INVALID: interaction states require a real trigger action',
    );
}

export const frontendSource =
  /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|scss|less)$/i;
export const viewSource = /\.(?:[jt]sx|vue|svelte|astro|html?)$/i;

export function cosmeticOnly(
  file: string,
  before: string,
  after: string,
): boolean {
  const colors = (code: string) =>
    code.replace(
      /([;{]\s*(?:color|background-color|border-color|outline-color|fill|stroke)\s*:\s*)#[a-f0-9]{3,8}(?=\s*[;}])/gi,
      '$1#COLOR',
    );
  if (/\.(?:css|scss|less)$/i.test(file))
    return colors(before) === colors(after);
  if (!/\.html?$/i.test(file)) return false;
  const presentation = (code: string) =>
    code.replace(
      /<!--[\s\S]*?-->|<(?:script|template)\b[^>]*>[\s\S]*?<\/(?:script|template)>|<style\b[^>]*>[\s\S]*?<\/style>|(<(h[1-6]|p|span)\b[^<>]*>)[^<>{}\r\n]+(<\/\2>)/gi,
      (
        match,
        opening: string | undefined,
        _tag: string | undefined,
        closing: string | undefined,
      ) =>
        opening
          ? `${opening}TEXT${closing}`
          : /^<style\b/i.test(match)
            ? colors(match)
            : match,
    );
  return presentation(before) === presentation(after);
}

// Prefer semantic trigger/panel signatures over generic click handlers and hover colors.
const signatures: Record<string, RegExp> = {
  dialog:
    /<(?:[\w]+\.)?(?:[\w]*Dialog(?:Trigger|Content|Root)?|[\w]*Modal)\b|aria-haspopup\s*=\s*['"]dialog['"]|role\s*=\s*['"](?:alert)?dialog['"]/i,
  drawer: /<(?:[\w]+\.)?(?:[\w]*Drawer|[\w]*Sheet)(?:Trigger|Content|Root)?\b/,
  dropdown:
    /<select\b|<(?:[\w]+\.)?(?:[\w]*Dropdown(?:Menu)?|[\w]*Combobox|[\w]*Select)(?:Trigger|Content|Root)?\b|aria-haspopup\s*=\s*['"](?:menu|listbox)['"]|role\s*=\s*['"](?:combobox|listbox)['"]/,
  popover:
    /\bpopovertarget\s*=|<(?:[\w]+\.)?[\w]*Popover(?:Trigger|Content|Root)?\b/i,
  'context-menu':
    /\b(?:onContextMenu|oncontextmenu|@contextmenu|on:contextmenu)\s*=|<(?:[\w]+\.)?[\w]*ContextMenu(?:Trigger|Content|Root)?\b/,
  'hover-reveal':
    /(?:group|peer)-hover:(?:visible|opacity-100|block|flex|inline-flex|grid)\b|:hover[^{}]*\{[^{}]*(?:opacity\s*:\s*1\b|visibility\s*:\s*visible\b|display\s*:\s*(?:block|flex|grid)\b)/,
  tabs: /role\s*=\s*['"]tablist['"]|<(?:[\w]+\.)?[\w]*Tabs(?:List|Trigger|Root)?\b/,
  disclosure:
    /<details\b|aria-expanded\s*=|<(?:[\w]+\.)?(?:[\w]*Accordion|[\w]*Collapsible)(?:Trigger|Content|Root)?\b/,
  tooltip:
    /role\s*=\s*['"]tooltip['"]|<(?:[\w]+\.)?[\w]*Tooltip(?:Trigger|Content|Root)?\b/,
};

export function interactionClues(source: string): string[] {
  const code = source.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\//g, '');
  return [
    ...new Set([
      ...Object.entries(signatures)
        .filter(([, pattern]) => pattern.test(code))
        .map(([id]) => id),
      ...Array.from(
        code.matchAll(
          /\bdata-starcode-interaction\s*=\s*['"]([a-z][a-z0-9-]{0,79})['"]/g,
        ),
        (m) => m[1] as string,
      ),
    ]),
  ];
}
