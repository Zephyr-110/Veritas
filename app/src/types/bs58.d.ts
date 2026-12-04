declare module "bs58" {
  interface Bs58 {
    encode(buffer: Uint8Array | number[]): string;
    decode(input: string): Uint8Array;
    decodeUnsafe(input: string): Uint8Array | undefined;
  }

  const bs58: Bs58;
  export default bs58;
}
