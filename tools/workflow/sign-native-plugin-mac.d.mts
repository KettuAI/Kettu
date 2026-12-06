// macOS 原生插件二进制签名与公证脚本类型声明。

export declare function parseDeveloperIdIdentity(
  output: string,
): { hash: string; name: string } | null
export declare function formatSigningIdentity(identityName: string): string
