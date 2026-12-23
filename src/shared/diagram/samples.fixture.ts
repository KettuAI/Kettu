// Made-up flows without lanes, as people write them, and some that are easy to draw badly.

import type { DiagramPage } from './format'
import { readMermaid } from './mermaid'
import { mergeMermaid } from './update'

const TEXT = {
  signIn: `flowchart TD
  A[Open the app] --> B{Signed in?}
  B -->|yes| C[Load the workspace]
  B -->|no| D[Show the sign-in page]
  D --> E{Password right?}
  E -->|no| D
  E -->|yes| C
  C --> F[Projects]
  C --> G[Sessions]
  C --> H[Settings]
  F --> I[(Cache)]
  G --> I
  H --> I`,
  services: `flowchart TB
  gw[Gateway]:::blue --> auth[Accounts]
  gw --> pay[Payments]
  gw --> search[Search]
  gw --> files[Files]
  auth --> db[(Main database)]
  pay --> db
  search --> idx[(Index)]
  files --> blob[(Storage)]
  pay -.-> mail[Mail]
  auth -.-> mail`,
  request: `flowchart LR
  a([Start]) --> b[Read the request] --> c{Valid?}
  c -->|no| d[Say what is wrong] --> z([End])
  c -->|yes| e[Find the customer] --> f{Known?}
  f -->|yes| g[Load history] --> h[Answer]
  f -->|no| i[Create a record] --> h
  h --> z`,
  order: `flowchart TD
  A[\u6536\u5230\u8ba2\u5355] --> B{\u5e93\u5b58\u591f\u5417\uff1f}
  B -->|\u591f| C[\u9501\u5b9a\u5e93\u5b58]
  B -->|\u4e0d\u591f| D[\u901a\u77e5\u91c7\u8d2d]
  D --> E[\u8865\u8d27\u5230\u4ed3]
  E --> B
  C --> F[\u6253\u5305]
  C --> G[\u5f00\u53d1\u7968]
  F --> H[\u53d1\u8d27]
  G --> H
  H --> I([\u5b8c\u6210])`,
  eight: `flowchart TD
  hub[Send the news] --> a[Mail] & b[Phone] & c[Web] & d[Print] & e[Radio] & f[Shop] & g[Post] & h[Chat]`,
  layers: `flowchart TD
  a[Plan] --> b[Draw] & c[Write]
  b --> d[Sketch] & e[Paint]
  c --> f[Draft] & g[Edit]
  d & e & f & g --> h[Bind] --> i([Print])`,
  loop: `flowchart TD
  a[Pick a seed] --> b[Plant it] --> c{Did it grow?}
  c -->|not yet| d[Water it] --> b
  c -->|yes| e[Pick the fruit] --> f{Any left?}
  f -->|yes| e
  f -->|no| g([Rest]) --> a`,
  long: `flowchart TD
  a[Start] --> b{Internationalization finished?}
  b -->|yes| c[Donaudampfschifffahrtsgesellschaft]
  b -->|no| d{Counterrevolutionaries?}
  d --> c`,
  branches: `flowchart LR
  a[Ask] --> b{Which way?}
  b -->|left| c[Walk]
  b -->|right| d[Ride]
  b -->|straight on| e[Swim]
  c & d & e --> f[Arrive]
  a --> g[Write it down]`,
}

export type SampleName = keyof typeof TEXT

function page(name: string, text: string): DiagramPage {
  return mergeMermaid({ id: name, name, nodes: [], edges: [] }, readMermaid(text).page!)
}

export const SAMPLES = Object.fromEntries(
  Object.entries(TEXT).map(([name, text]) => [name, page(name, text)]),
) as Readonly<Record<SampleName, DiagramPage>>
