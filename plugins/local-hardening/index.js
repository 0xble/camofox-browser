// Local deployment hardening, using the supported browser:launching hook.
export default function register(app, ctx) {
  ctx.events.on('browser:launching', ({ options }) => {
    options.firefoxUserPrefs = {
      ...options.firefoxUserPrefs,
      'browser.shell.checkDefaultBrowser': false,
      'browser.shell.defaultBrowserCheckCount': 0,
      'browser.startup.homepage_override.mstone': 'ignore',
      'toolkit.telemetry.enabled': false,
      'toolkit.telemetry.unified': false,
      'datareporting.healthreport.uploadEnabled': false,
      'datareporting.policy.dataSubmissionEnabled': false,
      'app.shield.optoutstudies.enabled': false,
      // Keep beta.30 automation semantics: beta.41's driver-only exemption
      // does not reach target=_blank retargeting in Firefox's parent process.
      'dom.disable_open_during_load': false,
      // Never hand slack://, zoommtg:// and similar links to a desktop app.
      // Their "open external application" prompt stalls every tab switch
      // in the window for 10-25 s. Through beta.41 Juggler waits for that
      // switch on the one input chain the whole browser shares, so mouse
      // input to every page times out, and closing the switching tab leaves
      // the chain wedged for good (fixed upstream in daijro/camoufox#1093).
      // Firefox loads an external scheme only when
      // network.protocol-handler.external.<scheme> (else external-default) is
      // true, so this blocks every scheme without a prompt. mailto is the one
      // scheme Firefox enables explicitly, so it is blocked by name.
      'network.protocol-handler.external-default': false,
      'network.protocol-handler.external.mailto': false,
    };
    ctx.log('info', 'local browser hardening applied', { defaultBrowserCheck: false, telemetry: false });
  });
}
