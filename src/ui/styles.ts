/** Adapted from DSH's MIT-licensed native CompactionItem and GenericCommandCard chrome. */
export const activityStyles =
  `
.shutter-row{padding:2px 0;--shutter-header-height:calc(24px + var(--dsh-content-font-delta,0px))}
.shutter-price-warning{color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px}
.shutter-title{font-weight:400}
.shutter-dot{background:var(--dsw-alias-label-caption);border-radius:1px;flex:none;width:2px;height:2px;margin:0 ` +
  `8px}
.shutter-label{min-width:0;font-size:var(--dsh-content-font-size-secondary,13px);` +
  'line-height:calc(24px + var(--dsh-content-font-delta,0px));text-overflow:ellipsis;white-space:nowrap;' +
  `overflow:hidden}
.shutter-button{width:100%;height:var(--shutter-header-height);border-radius:var(--dsw-radius-sm);min-width:0;` +
  'color:var(--dsw-alias-label-tertiary);font:inherit;text-align:left;background:none;border:none;align-items:center;' +
  `padding:0;display:flex;transition:color .1s}
.shutter-button:not(:disabled){cursor:pointer}
.shutter-button:hover{color:var(--dsw-alias-label-secondary)}
.shutter-button:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}
.shutter-leading{width:calc(16px + var(--dsh-content-font-delta,0px));` +
  'height:calc(16px + var(--dsh-content-font-delta,0px));flex:none;display:inline-grid;place-items:center;' +
  `margin-right:6px}
.shutter-leading svg{width:calc(14px + var(--dsh-content-font-delta,0px));` +
  `height:calc(14px + var(--dsh-content-font-delta,0px))}
.shutter-icon,.shutter-chevron{grid-area:1/1;display:inline-flex;align-items:center;justify-content:center}
.shutter-chevron,.shutter-button:not(:disabled):hover .shutter-icon,.shutter-button:not(:disabled):focus-visible ` +
  `.shutter-icon{opacity:0}
.shutter-button:not(:disabled):hover .shutter-chevron,.shutter-button:not(:disabled):focus-visible ` +
  `.shutter-chevron{opacity:1}
.shutter-row:has(.shutter-body) .shutter-button{position:sticky;top:0;z-index:7;background:var(--dsw-alias-bg-base);` +
  `border-radius:0}
.shutter-row:has(.shutter-body) .shutter-button:hover{background:var(--dsw-alias-interactive-bg-hover-solid)}
.shutter-body{padding:8px 0 4px 22px}
.shutter-body :has(>[data-code-block-banner]){top:var(--shutter-header-height)}
@media(prefers-reduced-motion:reduce){.shutter-button{transition:none}}
`

/** Same warning strip, card and button arrangement as the native approval composer. */
export const errorStyles =
  `
.shutter-error-root{padding:8px calc(var(--dsh-composer-side-clearance,0px) + 16px) 12px;display:flex;` +
  `justify-content:center}
.shutter-error-card{width:100%;max-width:var(--dsh-chat-content-width,760px);border:1px solid ` +
  'var(--dsw-alias-state-warn-secondary);border-radius:var(--dsw-radius-xl,16px);' +
  `background:var(--dsw-specific-input-major);box-shadow:var(--dsw-shadow-lv2);overflow:hidden}
.shutter-error-strip{display:flex;align-items:center;gap:8px;padding:10px 16px;` +
  `background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-primary)}
.shutter-error-body{padding:16px}.shutter-error-message{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;` +
  `color:var(--dsw-alias-label-secondary)}
.shutter-error-actions{display:flex;justify-content:flex-end;gap:8px;padding:14px 16px}
`

/** Compact control in DSH's native New Session options row. No footer positioning is involved. */
export const admissionStyles =
  `
.shutter-admission{display:inline-flex;align-items:center;gap:6px;min-width:0}
.shutter-admission-toggle{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;padding:4px 8px;` +
  'border:0;border-radius:var(--dsw-radius-sm);background:none;color:var(--dsw-alias-label-secondary);font:inherit;' +
  `font-size:13px;line-height:20px;cursor:pointer}
.shutter-admission-toggle>svg{flex:none;width:16px;height:16px}
.shutter-admission-toggle[aria-pressed=false]{color:var(--dsw-alias-label-tertiary)}
.shutter-admission-toggle:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}
.shutter-admission-toggle:disabled{cursor:default;opacity:.6}
.shutter-admission-error{color:var(--dsw-alias-state-error-primary);font-size:12px;overflow-wrap:anywhere}
`

/** Native dock pill and stat-dialog geometry, scoped to this plugin. */
// DSH renders ContextMeter after the dock slot. Flex order places Shutter
// after that native sibling; slot registration order only sorts slot entries.
export const footerStyles =
  `
.shutter-footer-anchor{order:1;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);` +
  `line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex}
.shutter-footer-pill{box-sizing:border-box;corner-shape:round;max-width:100%;color:var(--dsw-alias-label-tertiary);` +
  'font:inherit;line-height:inherit;white-space:nowrap;background:none;border:0;border-radius:999px;align-items:center;' +
  `gap:6px;padding:1px 8px;display:inline-flex;cursor:pointer}
.shutter-footer-pill>span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.shutter-footer-pill svg,.shutter-footer-title svg{flex:none;width:14px;height:14px}
.shutter-footer-pill:hover,` +
  '.shutter-footer-pill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);' +
  `color:var(--dsw-alias-label-secondary)}
.shutter-footer-panel{overflow:auto;z-index:1100;box-sizing:border-box;border-radius:var(--dsw-radius-lg);` +
  'background:var(--dsw-specific-menu);width:max-content;min-width:min(300px,100vw - 24px);' +
  'max-width:min(440px,100vw - 24px);backdrop-filter:var(--dsw-menu-backdrop-filter);' +
  '--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);' +
  `color:var(--dsw-alias-label-secondary);border:0;padding:16px;font-size:12px;line-height:18px;position:fixed}
.shutter-footer-title{color:var(--dsw-alias-label-primary);align-items:center;gap:6px;margin-bottom:8px;` +
  'font-weight:500;display:flex;flex-wrap:wrap}.shutter-footer-title-name{align-items:center;gap:6px;' +
  `display:inline-flex;margin-right:auto}
.shutter-footer-rollover+span{order:1;flex-basis:100%;min-width:0;overflow-wrap:anywhere}
.shutter-footer-details-button,.shutter-footer-rollover{flex:none;color:var(--dsw-alias-label-tertiary);` +
  'font:inherit;border:0;' +
  'border-radius:var(--dsw-radius-sm);background:none;padding:2px 4px;cursor:pointer}' +
  '.shutter-footer-details-button:hover,.shutter-footer-rollover:hover{background:var(--dsw-alias-interactive-bg-hover);' +
  `color:var(--dsw-alias-label-secondary)}
.shutter-footer-rule{border-top:.5px solid var(--dsw-alias-border-l2);margin-bottom:10px}
.shutter-footer-details{color:var(--dsw-alias-label-tertiary);grid-template-columns:minmax(76px,auto) minmax(0,1fr);` +
  `gap:6px 16px;margin:0;display:grid}
.shutter-footer-details dt,.shutter-footer-details dd{min-width:0;margin:0}.shutter-footer-details ` +
  `dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}
.shutter-footer-state{border-top:.5px solid var(--dsw-alias-border-l2);margin-top:12px;padding-top:10px;` +
  `display:flex;justify-content:space-between;align-items:center;gap:16px;color:var(--dsw-alias-label-tertiary)}
.shutter-footer-state-only{border-top:0;margin-top:0;padding-top:0}
/* Keep tooltip and button contents in flex layout so inline baselines do not change the row height. */
.shutter-footer-state>span,.shutter-footer-retry{display:inline-flex;align-items:center}
.shutter-footer-status-text{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary)}
.shutter-footer-retry{color:inherit;font:inherit;border:0;border-radius:var(--dsw-radius-sm);background:none;` +
  'padding:2px 4px;margin:-2px -4px;cursor:pointer}' +
  `.shutter-footer-retry:hover{background:var(--dsw-alias-interactive-bg-hover)}
.shutter-status-modal[role=dialog]{width:min(1200px,100%);height:min(900px,100%);max-height:100%;gap:0}
.shutter-status-modal-header{display:flex;align-items:center;gap:12px;flex:none;padding:22px 14px 12px 24px}
.shutter-status-modal-header h2{margin:0;min-width:0;font-size:16px;line-height:24px;font-weight:500;` +
  `color:var(--dsw-alias-label-primary)}
.shutter-status-action{flex:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;` +
  'min-width:28px;padding:0 6px;border:0;border-radius:var(--dsw-radius-sm);background:none;' +
  `color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}
.shutter-status-action:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}` +
  `.shutter-status-action:disabled{cursor:default;opacity:.5}
.shutter-status-close{margin-left:auto;padding:0;width:28px}
.shutter-status-modal-content{flex:1;min-height:0;overflow:auto;padding:20px 24px 0}
.shutter-status-sources{margin:24px 0;color:var(--dsw-alias-label-secondary)}
.shutter-status-sources summary{cursor:pointer}
.shutter-status-modal-content [data-markdown-variant=compact]>h3{margin:26px 0 10px;
font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary)}
.shutter-status-modal-content [data-markdown-variant=compact]>h3:first-child{margin-top:0}
.shutter-status-modal .shutter-status-modal-content td{color:var(--dsw-alias-label-primary)}
/* Override native wide/fill table widths uniformly; retain Markdown's per-column text alignment. */
.shutter-status-modal .shutter-status-modal-content table{width:100%;max-width:none;min-width:640px;` +
  `table-layout:fixed}
.shutter-status-modal .shutter-status-modal-content table:has(th:nth-child(4)){min-width:900px}
.shutter-status-modal .shutter-status-modal-content table :is(th,td){min-width:0;max-width:none;padding:10px 16px;` +
  `vertical-align:middle;font-variant-numeric:tabular-nums}
.shutter-indicator{display:inline-grid;place-items:center;width:12px;height:12px;flex:none;` +
  'color:var(--dsw-alias-state-success-primary)}' +
  '.shutter-indicator[data-color=yellow]{color:var(--dsw-alias-state-warn-primary)}' +
  `.shutter-indicator[data-color=red]{color:var(--dsw-alias-state-error-primary)}
.shutter-indicator[data-color=gray]{color:var(--dsw-alias-label-tertiary)}
.shutter-indicator[data-kind=dot]{border-radius:50%;background:currentColor;width:6px;height:6px;margin:0 3px}` +
  '.shutter-indicator svg{width:12px;height:12px}.shutter-indicator[data-spinning=true] ' +
  'svg{animation:shutter-footer-spin .9s linear infinite}.shutter-footer-note{margin:10px 0 0;' +
  `color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
@keyframes shutter-footer-spin{to{transform:rotate(360deg)}}` +
  `@media(prefers-reduced-motion:reduce){.shutter-indicator[data-spinning=true] svg{animation-duration:2s}}
`
