import { jest } from '@jest/globals';
import { createPluginEvents } from '../../lib/plugins.js';
import register from './index.js';

describe('local-hardening plugin', () => {
  test('uses the supported browser launch hook without discarding existing preferences', () => {
    const events = createPluginEvents();
    const log = jest.fn();
    register({}, { events, log });

    const options = { firefoxUserPrefs: { 'existing.preference': true } };
    events.emit('browser:launching', { options });

    expect(options.firefoxUserPrefs).toEqual(expect.objectContaining({
      'existing.preference': true,
      'browser.shell.checkDefaultBrowser': false,
      'toolkit.telemetry.enabled': false,
      'datareporting.healthreport.uploadEnabled': false,
      'app.shield.optoutstudies.enabled': false,
    }));
    expect(log).toHaveBeenCalledWith('info', 'local browser hardening applied', {
      defaultBrowserCheck: false,
      telemetry: false,
    });
  });

  test('pins the beta.30 automation popup policy over engine defaults', () => {
    const events = createPluginEvents();
    register({}, { events, log: jest.fn() });
    const options = { firefoxUserPrefs: { 'dom.disable_open_during_load': true, 'existing.preference': true } };

    events.emit('browser:launching', { options });

    expect(options.firefoxUserPrefs).toMatchObject({
      'dom.disable_open_during_load': false,
      'existing.preference': true,
    });
  });

  test('never hands external-scheme links to a desktop app', () => {
    const events = createPluginEvents();
    register({}, { events, log: jest.fn() });
    const options = { firefoxUserPrefs: {} };

    events.emit('browser:launching', { options });

    expect(options.firefoxUserPrefs).toMatchObject({
      'network.protocol-handler.external-default': false,
      'network.protocol-handler.external.mailto': false,
    });
    // Prompt bypasses would let any scheme still enabled launch silently.
    expect(options.firefoxUserPrefs).not.toHaveProperty('network.protocol-handler.warn-external-default');
    expect(options.firefoxUserPrefs).not.toHaveProperty('security.external_protocol_requires_permission');
  });
});
