import { LaptopIcon } from '@hugeicons/core-free-icons'
import {
  DYNAMIC_ISLAND_PLUGIN_ID,
  REMOTE_DESKTOP_PLUGIN_ID,
  type NativePluginId,
} from '@shared/native-plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import './native-plugin-icon.css'

/** 原生插件实体图标磁贴（Dynamic Island 使用 1:1 刘海胶囊 SVG，其余插件使用原生设备图标）。 */
export function NativePluginIcon({
  id,
  size = 'big',
}: {
  id: NativePluginId
  size?: 'row' | 'big' | 'small'
}) {
  const glyphSize = size === 'big' ? 40 : size === 'row' ? 24 : 15
  if (id === DYNAMIC_ISLAND_PLUGIN_ID) {
    if (id === REMOTE_DESKTOP_PLUGIN_ID) {
      return (
        <span className="k-native-tile" data-size={size} aria-hidden>
          <svg width={glyphSize} height={glyphSize} viewBox="0 0 28 28" fill="none">
            <rect
              x="3"
              y="5"
              width="22"
              height="14.5"
              rx="3"
              fill="currentColor"
              fillOpacity="0.12"
              stroke="currentColor"
              strokeOpacity="0.34"
              strokeWidth="1.2"
            />
            <path
              d="M10.5 23H17.5M14 19.5V23"
              stroke="currentColor"
              strokeOpacity="0.45"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
            <path d="M11.5 9.5L17.5 12.2L14.5 13.4L13.3 16.4L11.5 9.5Z" fill="var(--accent)" />
          </svg>
        </span>
      )
    }
    return (
      <span className="k-native-tile" data-size={size} aria-hidden>
        <svg width={glyphSize} height={glyphSize} viewBox="0 0 28 28" fill="none">
          <rect
            x="2"
            y="9"
            width="24"
            height="10"
            rx="5"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeOpacity="0.28"
            strokeWidth="1"
          />
          <circle cx="8" cy="14" r="2.2" fill="var(--attention-dot)" />
          <rect
            x="13"
            y="12.75"
            width="9"
            height="2.5"
            rx="1.25"
            fill="currentColor"
            fillOpacity="0.82"
          />
        </svg>
      </span>
    )
  }
  if (id === REMOTE_DESKTOP_PLUGIN_ID) {
    return (
      <span className="k-native-tile" data-size={size} aria-hidden>
        <svg width={glyphSize} height={glyphSize} viewBox="0 0 28 28" fill="none">
          <rect
            x="3"
            y="5"
            width="22"
            height="14.5"
            rx="3"
            fill="currentColor"
            fillOpacity="0.12"
            stroke="currentColor"
            strokeOpacity="0.34"
            strokeWidth="1.2"
          />
          <path
            d="M10.5 23H17.5M14 19.5V23"
            stroke="currentColor"
            strokeOpacity="0.45"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
          <path d="M11.5 9.5L17.5 12.2L14.5 13.4L13.3 16.4L11.5 9.5Z" fill="var(--accent)" />
        </svg>
      </span>
    )
  }
  return (
    <span className="k-native-tile" data-size={size} aria-hidden>
      <Icon icon={LaptopIcon} size={size === 'big' ? 30 : size === 'row' ? 20 : 14} />
    </span>
  )
}
