// How the page sits in the window: inside a thin frame in the space's tone, with rounded corners.
//
// The radius is one number shared by the two things that have to agree on it: the shell, which
// draws the frame and the place the page goes, and the engine, which rounds the page itself (the
// page is a native view laid over the shell, so the shell can't clip it).
//
// Pure: no Electron, no Node, no DOM.

export const PAGE_RADIUS = 10;
