// What a bypass list does to a request, checked against the desktop's session rules and the agent
// host's own matching, which must agree.

export interface BypassExample {
  list: string
  url: string
  /** Whether the request goes out without the proxy. */
  direct: boolean
}

const PRIVATE = '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7'

export const BYPASS_EXAMPLES: readonly BypassExample[] = [
  { list: PRIVATE, url: 'http://192.168.1.10:8080/api', direct: true },
  { list: PRIVATE, url: 'https://10.20.30.40/v1', direct: true },
  { list: PRIVATE, url: 'http://172.16.5.1/test', direct: true },
  { list: PRIVATE, url: 'http://172.31.255.255/', direct: true },
  { list: PRIVATE, url: 'http://172.32.0.1/', direct: false },
  { list: PRIVATE, url: 'http://11.0.0.1/', direct: false },
  { list: PRIVATE, url: 'http://[fc00::1]:8080/', direct: true },
  { list: PRIVATE, url: 'http://[fdff:1::2]/', direct: true },
  { list: PRIVATE, url: 'http://[fe00::1]/', direct: false },
  // The bits after the prefix do not count, and a prefix need not end on an octet.
  { list: '10.1.2.3/8', url: 'http://10.200.0.1/', direct: true },
  { list: '192.0.2.128/25', url: 'http://192.0.2.200/', direct: true },
  { list: '192.0.2.128/25', url: 'http://192.0.2.100/', direct: false },
  { list: '192.0.2.7/32', url: 'http://192.0.2.7/', direct: true },
  { list: '192.0.2.7/32', url: 'http://192.0.2.8/', direct: false },
  { list: '0.0.0.0/0', url: 'http://203.0.113.9/', direct: true },
  { list: '0.0.0.0/0', url: 'http://[2001:db8::1]/', direct: false },
  { list: '2001:db8:0:8000::/49', url: 'http://[2001:db8:0:9000::1]/', direct: true },
  { list: '2001:db8:0:8000::/49', url: 'http://[2001:db8:0:7000::1]/', direct: false },
  { list: '[fc00::]/7', url: 'http://[fd00::1]/', direct: true },
  { list: '[fc00::/7]', url: 'http://[fd00::1]/', direct: true },
  { list: 'FC00::/7', url: 'http://[fd00::1]/', direct: true },
  // An IPv4 address written as an IPv6 one is still that address.
  { list: '10.0.0.0/8', url: 'http://[::ffff:10.1.2.3]/', direct: true },
  // With a port, only that port, the scheme's own when the address names none.
  { list: '10.0.0.0/8:8080', url: 'http://10.1.2.3:8080/', direct: true },
  { list: '10.0.0.0/8:8080', url: 'http://10.1.2.3/', direct: false },
  { list: '10.0.0.0/8:443', url: 'https://10.1.2.3/', direct: true },
  { list: '10.0.0.0/8:443', url: 'http://10.1.2.3/', direct: false },
  { list: '10.0.0.0/8:80', url: 'http://10.1.2.3/', direct: true },
  { list: '10.0.0.0/8:8080', url: 'http://11.1.2.3:8080/', direct: false },
  { list: '[fc00::]/7:8080', url: 'http://[fd00::1]:8080/', direct: true },
  { list: '[fc00::/7]:8080', url: 'http://[fd00::1]:8080/', direct: true },
  { list: 'fc00::/7:8080', url: 'http://[fd00::1]:8080/', direct: true },
  { list: '[fc00::]/7:8080', url: 'http://[fd00::1]:9090/', direct: false },
  // A name is never looked up, nor taken for an address it begins like.
  { list: '0.0.0.0/0,::/0', url: 'http://intranet.example/', direct: false },
  { list: '10.0.0.0/8:8080', url: 'http://10.example.com:8080/', direct: false },
  // One written wrong does nothing, and the others in its list still do.
  { list: '10.0.0.0/33', url: 'http://10.0.0.0/', direct: false },
  { list: '10.0.0/8', url: 'http://10.0.0.1/', direct: false },
  { list: '10.0.0.0/', url: 'http://10.0.0.0/', direct: false },
  { list: 'fc00::/129', url: 'http://[fc00::]/', direct: false },
  { list: '10.0.0.0/8:0', url: 'http://10.0.0.1/', direct: false },
  { list: '10.0.0.0/8:70000', url: 'http://10.0.0.1/', direct: false },
  { list: '10.0.0.0/33,192.168.0.0/16', url: 'http://192.168.1.1/', direct: true },
  // Entries of other kinds beside a range with a port.
  { list: '10.0.0.0/8:8080,*.corp.example', url: 'https://git.corp.example/', direct: true },
  { list: '10.0.0.0/8:8080,.corp.example', url: 'https://git.corp.example/', direct: true },
  { list: '10.0.0.0/8:8080,corp.example:8443', url: 'https://corp.example:8443/', direct: true },
  { list: '10.0.0.0/8:8080,corp.example:8443', url: 'https://corp.example/', direct: false },
  { list: '10.0.0.0/8:8080,<local>', url: 'http://intranet/', direct: true },
  { list: '10.0.0.0/8:8080,192.168.0.0/16', url: 'http://192.168.1.1/', direct: true },
  { list: '10.0.0.0/8:8080,192.0.2.7', url: 'http://192.0.2.7/', direct: true },
  { list: '10.0.0.0/8:8080,*', url: 'http://example.com/', direct: true },
  // A domain covers itself and its subdomains, with a dot in front or without one.
  ...['example.com', '.example.com', 'Example.COM', 'example.com.'].flatMap((domain) =>
    [domain, `10.0.0.0/8,${domain}`, `10.0.0.0/8:8080,${domain}`].flatMap((list) => [
      { list, url: 'https://example.com/', direct: true },
      { list, url: 'http://example.com:8080/', direct: true },
      { list, url: 'https://api.example.com/', direct: true },
      { list, url: 'https://a.b.example.com/', direct: true },
      { list, url: 'https://notexample.com/', direct: false },
      { list, url: 'https://example.com.test/', direct: false },
      { list, url: 'https://com/', direct: false },
    ]),
  ),
  { list: 'intranet', url: 'http://intranet/', direct: true },
  { list: 'intranet', url: 'http://wiki.intranet/', direct: true },
  // A pattern, an address and a host with a port stay what they are.
  { list: '*.example.com', url: 'https://api.example.com/', direct: true },
  { list: '*.example.com', url: 'https://example.com/', direct: false },
  { list: '192.0.2.7', url: 'http://192.0.2.7/', direct: true },
  { list: '192.0.2.7', url: 'http://192.0.2.70/', direct: false },
  { list: 'example.com:8443', url: 'https://example.com:8443/', direct: true },
  { list: 'example.com:8443', url: 'https://example.com/', direct: false },
]

/** Entries that are meant as a range and name none. */
export const WRONG_RANGES: readonly string[] = [
  '10.0.0.0/33',
  '10.0.0/8',
  '10.0.0.0/',
  '010.0.0.0/8',
  '[10.0.0.0]/8',
  '10.0.0.0/8:0',
  '10.0.0.0/8:70000',
  '10.0.0.0/8/8',
  '256.0.0.0/8',
  'fc00::/129',
  'fc00::1::/64',
  'fe80::%en0/10',
  'corp.example/24',
  'https://10.0.0.0/8',
]
