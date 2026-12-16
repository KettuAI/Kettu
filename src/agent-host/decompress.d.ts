// The part of decompress's API Kettu uses; the package ships no types of its own.
declare module 'decompress' {
  export interface DecompressFile {
    path: string
    type: 'file' | 'directory' | 'symlink' | 'link'
    mode?: number
    data?: Buffer
    linkname?: string
  }

  export interface DecompressOptions {
    filter?(file: DecompressFile): boolean
    map?(file: DecompressFile): DecompressFile
    strip?: number
  }

  /** Decodes `input` into memory when `output` is omitted, or extracts into `output`. */
  export default function decompress(
    input: string | Buffer,
    output?: string,
    options?: DecompressOptions,
  ): Promise<DecompressFile[]>
}
