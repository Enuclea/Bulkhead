// Answering one of Electron's events once Electron has finished handing it round.
//
// Electron 45 hands a certificate-error to the page's listeners and then to the app's, and reads
// the request's address a second time to do it (AllowCertificateError in
// shell/browser/api/electron_api_app.cc). Answering frees that address inside Chromium. So an
// answer given inside the page's listener has Electron read freed memory: usually it still holds
// the address, and when it doesn't the whole browser goes down. The installed copy did, on
// 2026-12-04, seven minutes after a certificate exception was made.
//
// A microtask or process.nextTick is not late enough: both run as the listener returns, before
// Electron goes on to the app's listeners. setImmediate runs on a later turn of the loop.
//
// No Electron in this file, so the timing has a unit test.
export function afterEmit(answer: () => void): void {
  setImmediate(answer);
}
