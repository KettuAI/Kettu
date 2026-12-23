// The diagram type's viewer: a page of its own that shows a diagram, as published copies, prints
// and thumbnails do. The app draws the same page itself.

import './diagram.css'
import { mount } from '../common/mount'
import { DiagramViewer } from './diagram-viewer'

mount((config, view) => <DiagramViewer config={config} view={view} />)
