/** esbuild inlines .ttf imports as data URLs (see browser.ts loader). */
declare module '*.ttf' {
  const url: string;
  export default url;
}
