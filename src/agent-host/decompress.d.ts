// The part of decompress's API Kettu uses; the package ships no types of its own.
declare module 'decompress' {
  export interface DecompressFile {
    path: string
    type: 'file' | 'directory' | 'symlink' | 'link'
    mode?: number
  }

  export interface DecompressOptions {
    filter?(file: DecompressFile): boolean
    map?(file: DecompressFile): DecompressFile
    strip?: number
  }

  /** Extracts `input` into `output`, keeping each entry's mode bits. */
  export default function decompress(
    input: string,
    output?: string,
    options?: DecompressOptions,
  ): Promise<DecompressFile[]>
}
