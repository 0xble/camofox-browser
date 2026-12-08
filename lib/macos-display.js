import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';

const run = promisify(execFile);
const SCREEN_SCRIPT = `ObjC.import('AppKit');var screens=$.NSScreen.screens;var a=[];for(var i=0;i<screens.count;i++){var s=screens.objectAtIndex(i);var f=s.frame;a.push({name:ObjC.unwrap(s.localizedName),x:f.origin.x,y:f.origin.y,width:f.size.width,height:f.size.height})};JSON.stringify(a)`;

export async function findMainDisplay({ platform = os.platform(), execute = run } = {}) {
  if (platform !== 'darwin') throw new Error('native main display is only available on macOS');
  const { stdout } = await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCREEN_SCRIPT], {
    timeout: 1500, maxBuffer: 65536, env: { PATH: '/usr/bin:/bin', HOME: os.homedir() },
  });
  const [main] = JSON.parse(stdout);
  if (!main || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(main[key])) || main.width <= 0 || main.height <= 0)
    throw new Error('native main display was not found');
  return { left: Math.round(main.x), top: 0, width: Math.round(main.width), height: Math.round(main.height) };
}
