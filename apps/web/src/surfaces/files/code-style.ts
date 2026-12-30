export const codeStyle = `
:host {
  --diffs-font-family:var(--font-mono);
  --diffs-header-font-family:var(--font-ui);
  --diffs-font-size:calc(var(--reading-size) * .88);
  --diffs-line-height:calc(var(--reading-size) * 1.76);
  --diffs-bg:var(--bg-surface);
  --diffs-fg:var(--text-body,var(--text-primary));
  --diffs-bg-context-override:var(--bg-surface);
  --diffs-bg-context-gutter-override:var(--bg-surface);
  --diffs-bg-buffer-override:var(--bg-surface);
  --diffs-bg-separator-override:var(--bg-hover);
  --diffs-fg-number-override:var(--text-tertiary);
  --diffs-addition-color-override:var(--success);
  --diffs-deletion-color-override:var(--danger);
  --diffs-modified-color-override:var(--accent);
  --diffs-bg-selection-override:var(--bg-selected);
  --diffs-bg-selection-number-override:var(--diffs-bg-selection-override);
  --diffs-bg-addition-override:color-mix(in srgb,var(--success) 9%,var(--bg-surface));
  --diffs-bg-deletion-override:color-mix(in srgb,var(--danger) 9%,var(--bg-surface));
  --diffs-bg-addition-number-override:var(--diffs-bg-addition-override);
  --diffs-bg-deletion-number-override:var(--diffs-bg-deletion-override);
  --diffs-bg-addition-emphasis-override:color-mix(in srgb,var(--success) 15%,var(--bg-surface));
  --diffs-bg-deletion-emphasis-override:color-mix(in srgb,var(--danger) 15%,var(--bg-surface));
  --diffs-tab-size:2;
  --diffs-min-number-column-width:5.8ch;
  tab-size:2;
}
[data-column-number] { font-size:var(--ui-text-xs); }
[data-column-number][data-selected-line] { color:var(--accent); }
[data-code] {
  font-synthesis-weight:none;
  font-variant-ligatures:none;
  scrollbar-width:thin;
  scrollbar-color:var(--border-strong) transparent;
}
`;
