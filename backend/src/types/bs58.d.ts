// bs58@4.0.1（installed 版本）不带 TypeScript 类型（4.x 是纯 JS 包），
// 之后升级到 5.x+ 会自带类型，届时删掉这个文件即可。
declare module 'bs58' {
  export function encode(buffer: Uint8Array): string;
  export function decode(str: string): Uint8Array;
  const bs58: { encode: typeof encode; decode: typeof decode };
  export default bs58;
}
