'use strict';
/**
 * Bridge selector. The two implementations live in bridge-mock.js and
 * bridge-http.js so the IPC surface stays small and reviewable.
 *
 * Electron: window.blackMirror comes from preload.cjs.
 * Browser preview: MockBridge provides simulated data.
 * Ubuntu live preview: HttpBridge talks to the local backend.
 */
window.Bridge = window.blackMirror || (wantLive() ? new HttpBridge(apiUrl()) : new MockBridge());
window.PreviewMode = !window.blackMirror && !(window.Bridge instanceof HttpBridge);
window.LiveWeb = window.Bridge instanceof HttpBridge;
