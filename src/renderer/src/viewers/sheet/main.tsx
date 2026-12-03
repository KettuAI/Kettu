// The sheet type's viewer: a workbook's grid, which the window drives in the artifact viewer.

import './sheet.css'
import { mount } from '../common/mount'
import { SheetViewer } from './sheet-viewer'

mount((config, view) => <SheetViewer config={config} view={view} />)
