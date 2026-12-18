// noVNC ships JavaScript without type declarations. The Deck uses only a few members of its RFB class
// (components/terminal/ConsoleView.tsx); they are typed loosely here.
declare module '@novnc/novnc' {
  const RFB: any
  export default RFB
}
