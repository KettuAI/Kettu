# Theme Tokens and Selectors Reference

This reference documents the tokens and stable DOM selectors exposed by the Kettu renderer for themes.

- Non-color value tokens are defined in `src/shared/theme-tokens.ts` (`THEME_VALUE_TOKENS`) with their CSS custom property defaults in `src/renderer/src/styles/theme.css` and `src/renderer/src/styles/tokens.css`.
- Color tokens are defined in `src/shared/themes.ts` (`THEME_TOKENS`) with light and dark defaults in `src/renderer/src/styles/tokens.css`.
- Tailwind theme mappings live in `src/renderer/src/styles/theme.css`.

## Precedence and Boundaries

- **User font sizes stay user-owned**: Base prose size (`--prose-size`, `--thread-prose-size`) and base code size (`--text-code`, `--code-size`, `--code-size-offset`) are controlled exclusively by Settings > Appearance. Themes only adjust type-scale ratios, line heights, letter spacing, and font weights; switching themes never changes the user's chosen text size or code font size.
- **Interface text size stays user-owned**: Settings > Appearance > Text sets the interface's base size (`--ui-px`, 12 to 16, default 13), and `--ui-scale` is its ratio to 13. Every interface text step, row, control, menu, and dialog width multiplies by `--ui-scale`. Themes cannot set either; the row, control, button, and card header heights a theme gives are its values at 13 px and scale with the rest. Theme CSS that sets its own pixel sizes should multiply them by `var(--ui-scale)`.
- **Reduce motion wins over themes**: When the operating system enables `prefers-reduced-motion: reduce` or the user sets Settings > Appearance > Reduce motion to `always`, Kettu forces `--motion-scale: 0` and `--motion-none: on` with `!important` and disables JavaScript-driven transitions and animations.
- **Reduce transparency wins over themes**: When the operating system enables `prefers-reduced-transparency: reduce`, Kettu forces every `--blur-*` token to `0px`, disables `backdrop-filter`, and flattens translucent sidebar, popover, and dialog backgrounds to opaque colors.
- **Brand marks stay outside themes**: Kettu's app mark (`--app-mark`, `--app-mark-tile`, `--kettu-tile`) and each agent's brand colors (`--brand-*`) are intentionally excluded from `THEME_TOKENS` and `THEME_VALUE_TOKENS`.
- **Approvals and sign-in follow the theme**: Permission and command approvals, install and publish confirmations, plugin permission consent, sign-in and secret entry, delete confirmations, and update prompts take the theme's tokens, fonts, `theme.css`, and components like everything else (from 0.1.98; earlier versions draw them in the built-in theme). They carry `data-kettu-trust` with their kind, such as `permission` or `sign-in`. Every word on them is Kettu's: text that CSS writes (`content`, `list-style-type` and the like) and words a component template writes itself are left out there. The steps of an animation write no text anywhere: such a declaration in `@keyframes` is taken out, and the rest of the animation plays (from 0.1.99). With **Settings › Appearance › Keep approvals and sign-in in Kettu's look** on, they stay in the built-in theme inside an isolated Shadow DOM layer, where Kettu draws every part itself, menus and popovers opened from there included (from 0.1.99). A theme's own error notices and "Restore default appearance" always stay there.
- **All other interface colors derive from theme tokens**: Every other custom property in `tokens.css` is either a documented token in `THEME_TOKENS` / `THEME_VALUE_TOKENS` or derived from one via `color-mix()` or relative colors (`rgb(from ...)` / `oklch(from ...)`), enforced by `pnpm lint`. Palette-only themes therefore theme the whole interface cohesively without specifying every area token.
- **Component slots fall back to the theme palette**: Every component-slot and area color token defaults to the semantic palette token it derives from, so themes that only define base palette tokens stay cohesive automatically.
- **Mobile client compatibility**: Mobile clients ignore desktop/web-specific color tokens they do not consume (such as menu bar tray panel, embedded renderer, onboarding, or desktop pane tokens) and fall back to each platform's built-in colors.

## Package Files

A format 2 theme package holds `theme.json`, an optional `theme.css`, `assets/`, and `components/` with the templates of the parts of the interface the theme draws itself ([reference](./theme-components.md)).

- **Files Kettu does not know are left out**: a package may carry files a newer Kettu reads. An older one installs the theme without them and names them after installing. Unknown types inside `assets/`, unsafe paths, and files over their size limit still refuse the package.
- **A package of components alone** has no `light`, `dark`, `fonts`, `tokens`, `backgrounds`, `window`, `icons`, `sounds` or `theme.css`. Using it changes only the parts it draws and leaves the user's theme as it is (from 0.1.98). The user can also take one component of any theme, under **Components** on its page or among the installed themes.
- **Saving a file shows it at once** (from 0.1.98): Kettu watches its themes folder, so an installed theme can be edited in place. **Show in Finder** on the theme's page opens it. A template or style with a mistake leaves that part to Kettu, and the theme's page names the file and the line. Kettu checks each part when it installs the theme and again before it draws it, and one that fails takes no other part with it (from 0.1.99).
- **Inspect components** (from 0.1.98), in the menu of a theme's page and under **Components** among the installed themes, shows what each part of the running app is called, which theme draws it, and its fields and actions. It copies the template and style to start from.
- **The menu bar panel draws a theme's parts too** (from 0.1.99): `tray.widget` for its widgets, each kind in each of its sizes, and `usage.limits` for the plan limits of an account. The panel is a page of its own that loads the theme in use for these two parts only, and `theme.css` does not reach it. Kettu keeps the grid: a template draws inside the place of its widget, so moving, resizing and removing widgets works the same with any theme.
- **`usage.limits` in the panel** has `place` `account`, as on the account card, and `panel` with the size of the widget it stands in. A template written before 0.1.99 draws its account card there, except in the narrow `4x1`, which Kettu draws unless the template reads `panel`.
- **`minKettuVersion`** in `theme.json`, such as `"0.2.0"`, is the oldest Kettu the theme works with. An older one refuses the theme and says which version it needs.
- **`layout`** in `theme.json` arranges groups of the interface by their public name: `at` places a group, `show` leaves it out, `order` and `hide` take ids of its entries, and `hover` shows entries only while their row is pointed at. It is a default: an arrangement the user made wins.

## Non-Color Value Tokens

Each key `<name>` in `THEME_VALUE_TOKENS` (`src/shared/theme-tokens.ts`) maps to the CSS custom property `--<name>`. Length values are in pixels (`px`); numeric letter-spacing values are unitless `em` multipliers (CSS applies `calc(var(--letter-spacing-*) * 1em)`).

### Shape and Borders

| Token                 | Kind     | Range / Values | Default | Notes                                                                      |
| --------------------- | -------- | -------------- | ------- | -------------------------------------------------------------------------- |
| `radius`              | `length` | `0` .. `24`    | `6`     | Base corner radius; derived radius steps scale from this unless overridden |
| `radius-xs`           | `length` | `0` .. `12`    | `2`     | Extra-small radius (default `radius / 3`)                                  |
| `radius-sm`           | `length` | `0` .. `16`    | `4.2`   | Small radius (default `radius * 0.7`)                                      |
| `radius-md`           | `length` | `0` .. `18`    | `4.8`   | Medium radius (default `radius * 0.8`)                                     |
| `radius-lg`           | `length` | `0` .. `24`    | `6`     | Large radius (default `radius`)                                            |
| `radius-tile`         | `length` | `0` .. `24`    | `7.2`   | Compact tile and icon button radius (default `radius * 1.2`)               |
| `radius-xl`           | `length` | `0` .. `28`    | `9.6`   | Extra-large radius (default `radius * 1.6`)                                |
| `radius-2xl`          | `length` | `0` .. `32`    | `12`    | 2XL radius (default `radius * 2`)                                          |
| `radius-card`         | `length` | `0` .. `32`    | `12`    | Cards, sheets, and panels                                                  |
| `radius-modal`        | `length` | `0` .. `32`    | `12`    | Modal frames                                                               |
| `radius-dialog`       | `length` | `0` .. `32`    | `12`    | Dialog frames                                                              |
| `radius-segments`     | `length` | `0` .. `24`    | `8`     | Segmented control track                                                    |
| `radius-segment`      | `length` | `0` .. `20`    | `6`     | Segmented control item                                                     |
| `radius-pill`         | `length` | `0` .. `9999`  | `9999`  | Pill and capsule surfaces                                                  |
| `hairline`            | `length` | `0` .. `3`     | `1`     | Hairline ring and divider thickness                                        |
| `border-width`        | `length` | `0` .. `4`     | `1`     | Standard border thickness                                                  |
| `border-width-strong` | `length` | `0` .. `4`     | `1.5`   | Emphasized border and active ring thickness                                |
| `border-width-focus`  | `length` | `0` .. `4`     | `1.5`   | Keyboard focus ring outline width                                          |

### Elevation and Shadows

| Token                     | Kind     | Default (light)                                                 | Notes                               |
| ------------------------- | -------- | --------------------------------------------------------------- | ----------------------------------- |
| `elevation-card`          | `shadow` | `0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px rgb(0 0 0 / 5%)`    | Cards and flat raised containers    |
| `elevation-control`       | `shadow` | `0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px rgb(0 0 0 / 5%)`    | Resting controls and inputs         |
| `elevation-control-hover` | `shadow` | `0 1px 1px -1px rgb(0 0 0 / 12%), 0 1px 2px rgb(0 0 0 / 6%)`    | Hovered outline controls            |
| `elevation-raised`        | `shadow` | `0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px rgb(0 0 0 / 5%)`    | Selected rows and raised pills      |
| `elevation-float`         | `shadow` | `0 1px 2px rgb(0 0 0 / 5%), 0 10px 24px -10px rgb(0 0 0 / 14%)` | Floating toolbars and composer lift |
| `elevation-popover`       | `shadow` | `0 12px 28px -10px rgb(0 0 0 / 16%), 0 1px 2px rgb(0 0 0 / 5%)` | Popovers, menus, and hover cards    |
| `elevation-dialog`        | `shadow` | `0 24px 56px -16px rgb(0 0 0 / 22%), 0 1px 2px rgb(0 0 0 / 5%)` | Dialogs and settings modal          |
| `elevation-toast`         | `shadow` | A hairline and three soft layers, see [Toasts](#12-toasts)      | Toast stack notifications           |
| `elevation-primary`       | `shadow` | `0 2px 4px rgb(0 0 0 / 10%)`                                    | Primary action elevation            |
| `elevation-thumb`         | `shadow` | `0 1px 3px rgb(0 0 0 / 22%)`                                    | Switch and slider thumb shadow      |
| `elevation-sunk`          | `shadow` | `0 0 #0000`                                                     | Pressed or recessed controls        |
| `elevation-sheet`         | `shadow` | `0 0 #0000`                                                     | Main workbench sheets               |
| `elevation-tray-pop`      | `shadow` | `0 -14px 32px -16px rgb(0 0 0 / 22%)`                           | Upward-expanding composer trays     |
| `elevation-attention`     | `shadow` | `0 16px 36px -22px rgb(30 45 70 / 25%)`                         | Attention and approval cards        |

### Backdrop Blur

When `blur-surface`, `blur-sidebar`, or `blur-overlay` is greater than `0px`, Kettu applies `backdrop-filter: blur(...)` to matching floating surfaces, the sidebar, or modal scrims. System `prefers-reduced-transparency: reduce` overrides all blur tokens to `0px`.

| Token          | Kind     | Range       | Default | Notes                                                |
| -------------- | -------- | ----------- | ------- | ---------------------------------------------------- |
| `blur-surface` | `length` | `0` .. `40` | `0`     | Floating surfaces (popovers, dialogs, menus, toasts) |
| `blur-sidebar` | `length` | `0` .. `40` | `0`     | Sidebar backdrop blur                                |
| `blur-overlay` | `length` | `0` .. `40` | `0`     | Modal and search scrim backdrop blur                 |
| `blur-subtle`  | `length` | `0` .. `40` | `6`     | Light glass controls and workflow panels             |
| `blur-medium`  | `length` | `0` .. `40` | `12`    | Media viewer scrim and floating bars                 |
| `blur-strong`  | `length` | `0` .. `40` | `18`    | Heavy HUD and frosted surfaces                       |

### Typography (Ratios, Line Heights, Letter Spacing, Weights)

| Token                    | Kind     | Range             | Default  | Notes                                                                 |
| ------------------------ | -------- | ----------------- | -------- | --------------------------------------------------------------------- |
| `type-scale-display`     | `number` | `0.75` .. `1.5`   | `1`      | Multiplier for display, title, greeting, figure, and section headings |
| `type-scale-heading`     | `number` | `0.8` .. `1.4`    | `1`      | Multiplier for headings, subheadings, and dialog titles               |
| `type-scale-small`       | `number` | `0.8` .. `1.2`    | `1`      | Multiplier for small text, hints, metadata, and `text-xs`             |
| `type-scale-caption`     | `number` | `0.8` .. `1.25`   | `1`      | Multiplier for captions, badges, counts, and key caps                 |
| `type-ratio-h1`          | `number` | `1.05` .. `2.2`   | `1.3333` | Markdown `h1` ratio relative to prose size                            |
| `type-ratio-h2`          | `number` | `1` .. `1.8`      | `1.1`    | Markdown `h2` ratio relative to prose size                            |
| `type-ratio-h3`          | `number` | `0.95` .. `1.5`   | `1`      | Markdown `h3` ratio relative to prose size                            |
| `type-ratio-prose-muted` | `number` | `0.75` .. `1`     | `0.88`   | Markdown table/caption ratio relative to prose size                   |
| `line-height-ui`         | `number` | `1.15` .. `1.8`   | `1.4`    | Default UI text line height                                           |
| `line-height-prose`      | `number` | `1.25` .. `2.1`   | `1.65`   | Agent Markdown prose line height                                      |
| `line-height-prose-user` | `number` | `1.2` .. `2`      | `1.55`   | User message bubble prose line height                                 |
| `line-height-code`       | `number` | `1.2` .. `2.2`    | `1.7`    | Code block and diff line height (scales `--code-line-height`)         |
| `line-height-heading`    | `number` | `1.05` .. `1.7`   | `1.4`    | Section and Markdown heading line height                              |
| `line-height-title`      | `number` | `1.05` .. `1.6`   | `1.2`    | Display and page title line height                                    |
| `line-height-tight`      | `number` | `1` .. `1.6`      | `1.35`   | Compact dialog and card title line height                             |
| `letter-spacing-ui`      | `number` | `-0.04` .. `0.08` | `0`      | UI text tracking in `em`                                              |
| `letter-spacing-prose`   | `number` | `-0.04` .. `0.08` | `0`      | Prose tracking in `em`                                                |
| `letter-spacing-heading` | `number` | `-0.05` .. `0.08` | `0`      | Heading tracking in `em`                                              |
| `letter-spacing-title`   | `number` | `-0.06` .. `0.08` | `0`      | Page title tracking in `em`                                           |
| `letter-spacing-code`    | `number` | `-0.04` .. `0.1`  | `0`      | Code tracking in `em`                                                 |
| `weight-normal`          | `number` | `300` .. `500`    | `400`    | Normal font weight                                                    |
| `weight-medium`          | `number` | `400` .. `650`    | `500`    | Medium font weight                                                    |
| `weight-semibold`        | `number` | `500` .. `750`    | `600`    | Semibold font weight                                                  |
| `weight-bold`            | `number` | `600` .. `900`    | `700`    | Bold font weight                                                      |

### Density, Heights, and Spacing

| Token                | Kind     | Range           | Default | Notes                                                                      |
| -------------------- | -------- | --------------- | ------- | -------------------------------------------------------------------------- |
| `spacing-scale`      | `number` | `0.75` .. `1.5` | `1`     | Multiplies `--space-1` through `--space-6`, `--sheet-gap`, and scaled gaps |
| `row-height`         | `length` | `24` .. `48`    | `32`    | Menu items and standard list rows                                          |
| `sidebar-row-height` | `length` | `24` .. `44`    | `30`    | Sidebar navigation and session rows                                        |
| `control-height`     | `length` | `22` .. `40`    | `28`    | Compact controls and small buttons                                         |
| `control-height-sm`  | `length` | `20` .. `36`    | `24`    | Extra-small controls and icon-xs buttons                                   |
| `control-height-lg`  | `length` | `28` .. `48`    | `36`    | Large buttons and search rows                                              |
| `button-height`      | `length` | `24` .. `44`    | `32`    | Standard buttons, inputs, and select triggers                              |
| `card-header`        | `length` | `28` .. `56`    | `40`    | Card header bar height                                                     |
| `top-bar`            | `length` | `40` .. `68`    | `52`    | Sheet top bar height                                                       |
| `sheet-gap`          | `length` | `0` .. `20`     | `8`     | Desk gap around and between sheets                                         |
| `composer-min`       | `length` | `40` .. `120`   | `56`    | Minimum composer body height                                               |

### Motion

| Token           | Kind     | Range / Values                                                                                                                                                                                                         | Default                          | Notes                                                                           |
| --------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------- |
| `motion-scale`  | `number` | `0` .. `3`                                                                                                                                                                                                             | `1`                              | Multiplies every `--duration-*` token; `0` collapses timed transitions          |
| `motion-easing` | `enum`   | `cubic-bezier(0.2, 0.8, 0.2, 1)`, `cubic-bezier(0.22, 1, 0.36, 1)`, `cubic-bezier(0.16, 1, 0.3, 1)`, `cubic-bezier(0.165, 0.84, 0.44, 1)`, `cubic-bezier(0.4, 0, 0.2, 1)`, `ease`, `ease-out`, `ease-in-out`, `linear` | `cubic-bezier(0.2, 0.8, 0.2, 1)` | Default interface easing curve (`--ease-standard`)                              |
| `motion-none`   | `enum`   | `off`, `on`                                                                                                                                                                                                            | `off`                            | Disables motion and looping animations when `on` (OS reduce-motion always wins) |

## Component Slots

Each component slot exposes both non-color geometry tokens (`THEME_VALUE_TOKENS`) and color tokens (`THEME_TOKENS`).

### 1. Message (User Bubble and Agent Reply Area)

- **Value tokens**:
  - `message-user-radius` (`length`, `0..32`, default `12`)
  - `message-user-padding-x` (`length`, `0..32`, default `14`)
  - `message-user-padding-y` (`length`, `0..24`, default `8`)
  - `message-user-border-width` (`length`, `0..4`, default `0`)
  - `message-user-shadow` (`shadow`, default `none`)
  - `message-agent-radius` (`length`, `0..32`, default `0`)
  - `message-agent-padding-x` (`length`, `0..32`, default `0`)
  - `message-agent-padding-y` (`length`, `0..24`, default `0`)
  - `message-agent-border-width` (`length`, `0..4`, default `0`)
  - `message-agent-shadow` (`shadow`, default `none`)
- **Color tokens**: `message-user-bg` (fallback `bg-hover`), `message-user-fg` (`text-primary`), `message-user-border` (`transparent`), `message-agent-bg` (`transparent`), `message-agent-fg` (`text-primary`), `message-agent-border` (`transparent`).
- **Selectors**: `[data-kettu-slot="message-user"]`, `[data-kettu-slot="message-user-bubble"]`, `[data-kettu-slot="message-agent"]`.

### 2. Links

- **Value tokens**:
  - `link-weight` (`number`, `300..700`, default `400`)
  - `link-underline` (`enum`: `always` | `hover` | `none`, default `always`)
  - `link-underline-width` (`length`, `0..4`, default `1`)
  - `link-underline-offset` (`length`, `0..8`, default `3`)
  - `link-icon-radius` (`length`, `0..12`, default `3`)
- **Color tokens**: `link`, `link-hover`, `link-underline-color` (`border-strong`), `link-underline-hover-color` (`link-hover`), `link-icon-bg` (`transparent`).
- **Selectors**: `[data-kettu-slot="link"]`, `[data-kettu-slot="link-icon"]` (with `[data-local]` on local addresses).

### 3. Code Block

- **Value tokens**:
  - `code-block-radius` (`length`, `0..24`, default `9.6`)
  - `code-block-border-width` (`length`, `0..4`, default `0.5`)
  - `code-block-header-height` (`length`, `24..48`, default `32`)
  - `code-block-shadow` (`shadow`, default `none`)
- **Color tokens**: `bg-code-block`, `code-block-header-bg` (`transparent`), `code-block-header-fg` (`text-secondary`), `code-block-border` (`border-subtle`), plus syntax tokens `--syntax-*`.
- **Selectors**: `[data-kettu-slot="code-block"]`, `[data-kettu-slot="code-block-header"]`.

### 4. Composer

- **Value tokens**:
  - `composer-radius` (`length`, `0..32`, default `16`)
  - `composer-border-width` (`length`, `0..4`, default `0.5`)
  - `composer-shadow` (`shadow`, default `0 0 0 0.5px rgb(0 0 0 / 6%), 0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px 0 rgb(0 0 0 / 5%)`)
  - `composer-min` (`length`, `40..120`, default `56`)
- **Color tokens**: `composer-bg` (`bg-surface`), `composer-tray-bg` (`bg-subtle`), `composer-border` (`border-subtle`), `composer-fg` (`text-primary`), `composer-send-bg` (`primary-from`), `composer-send-fg` (`primary-foreground`).
- **Selectors**: `[data-kettu-region="composer"]`, `[data-kettu-slot="composer-tray"]`, `[data-kettu-slot="composer-send"]`.

### 5. Sidebar

- **Value tokens**:
  - `sidebar-item-radius` (`length`, `0..20`, default `8`)
  - `sidebar-row-height` (`length`, `24..44`, default `30`)
  - `blur-sidebar` (`length`, `0..40`, default `0`)
- **Color tokens**: `bg-sidebar`, `sidebar-item-fg` (`text-primary`), `sidebar-item-hover-bg` (`bg-hover`), `sidebar-item-hover-fg` (`text-primary`), `sidebar-item-active-bg` (`bg-selected`), `sidebar-item-active-fg` (`text-primary`), `sidebar-group-fg` (`text-tertiary`).
- **Selectors**: `[data-kettu-region="sidebar"]`, `[data-kettu-slot="sidebar-item"]` (active via `[aria-current="page"]`), `[data-kettu-slot="sidebar-group"]`.

### 6. Tabs

- **Value tokens**:
  - `tab-height` (`length`, `22..44`, default `28`)
  - `tab-radius` (`length`, `0..20`, default `8`)
  - `tab-active-shadow` (`shadow`, default `0 0 0 1px rgb(0 0 0 / 10%), 0 1px 2px rgb(0 0 0 / 4%), 0 2px 4px -2px rgb(0 0 0 / 6%)`)
- **Color tokens**: `tab-track-bg` (`bg-subtle`), `tab-bg` (`transparent`), `tab-fg` (`text-secondary`), `tab-hover-bg` (`bg-hover`), `tab-hover-fg` (`text-primary`), `tab-active-bg` (`bg-app`), `tab-active-fg` (`text-primary`), `tab-indicator` (`text-primary`).
- **Selectors**: `[data-kettu-slot="tabs"]`, `[data-kettu-slot="tab"]` (active via `[data-selected]`, `[data-active]`, or `[aria-selected="true"]`).

### 7. Buttons

- **Value tokens**:
  - `button-height` (`length`, `24..44`, default `32`)
  - `button-radius` (`length`, `0..24`, default `9.6`)
  - `button-radius-sm` (`length`, `0..20`, default `7`)
  - `button-font-weight` (`number`, `300..700`, default `500`)
  - `button-shadow` (`shadow`, default `none`)
- **Color tokens**: `primary-from`, `primary-to`, `primary-hover-from`, `primary-hover-to`, `primary-foreground`, `button-secondary-bg` (`bg-subtle`), `button-secondary-fg` (`text-primary`), `button-secondary-hover-bg` (`bg-hover`), `button-outline-bg` (`bg-surface`), `button-outline-fg` (`text-primary`), `button-outline-border` (`border-default`), `button-ghost-fg` (`text-secondary`), `button-ghost-hover-bg` (`bg-hover`), `button-destructive-bg` (`danger`), `button-destructive-fg` (`bg-surface`).
- **Selectors**: `[data-kettu-slot="button"]` with `[data-variant="default" | "outline" | "secondary" | "ghost" | "destructive" | "destructive-outline" | "destructive-tint" | "link" | "quiet"]` and `[data-size]`.

### 8. Switches

- **Value tokens**:
  - `switch-width` (`length`, `24..48`, default `32`)
  - `switch-height` (`length`, `14..28`, default `20`)
  - `switch-radius` (`length`, `0..9999`, default `6`)
  - `switch-thumb-radius` (`length`, `0..9999`, default `4.5`)
  - `switch-thumb-shadow` (`shadow`, default `0 1px 3px rgb(0 0 0 / 22%)`)
- **Color tokens**: `switch-on`, `switch-off` (`track`), `switch-thumb`.
- **Selectors**: `[data-kettu-slot="switch"]` (`[data-checked]`, `[data-unchecked]`, `[data-size]`), `[data-kettu-slot="switch-thumb"]`.

### 9. Scrollbars

Kettu draws every scrollbar itself, the same on each platform: nothing at rest, a thin bar while the user scrolls that fades a moment after, and a wider bar on a faint track when the pointer reaches it.

- **Value tokens**:
  - `scrollbar-size` (`length`, `4..18`, default `10`): the gutter a scroller keeps
  - `scrollbar-size-tight` (`length`, `4..18`, default `8`): the gutter in menus, popovers, text fields and the sidebar's list
  - `scrollbar-inset` (`length`, `0..6`, default `2`): the bar's gap to the edge
  - `scrollbar-thumb-size` (`length`, `2..14`, default `4`): the bar while scrolling
  - `scrollbar-thumb-size-hover` (`length`, `2..14`, default `8`): the bar under the pointer and while dragged
  - `scrollbar-radius` (`length`, `0..9999`, default `9999`)
  - `scrollbar-width` (`enum`: `auto` | `thin` | `none`, default `auto`): where a scroller follows it, `auto` lets Kettu draw the bar, `thin` shows the system's thin bar and `none` hides it
- **Color tokens**: `scrollbar-thumb` (while scrolling), `scrollbar-thumb-hover` (under the pointer, falls back to `scrollbar-thumb`), `scrollbar-thumb-active` (dragged, falls back to `scrollbar-thumb-hover`), `scrollbar-track` (`transparent`), `scrollbar-track-hover` (`bg-hover`), `scrollbar-track-active` (`bg-selected`). The terminal's bar takes the same colors.
- **Selectors**: `[data-kettu-slot="scrollbar"]`, `[data-kettu-slot="scrollbar-thumb"]` (for custom ScrollArea bars; native scrollbars read `--scrollbar-*` directly).

### 10. Subagent Results

- **Value tokens**:
  - `subagent-radius` (`length`, `0..24`, default `10`)
  - `subagent-shadow` (`shadow`, default `0 0 0 0.5px rgb(0 0 0 / 6%), 0 1px 1px -1px rgb(0 0 0 / 10%), 0 1px 2px 0 rgb(0 0 0 / 5%)`)
- **Color tokens**:
  - Container: `subagent-bg` (`bg-surface`), `subagent-border` (`border-subtle`)
  - Done: `subagent-done` (`success`), `subagent-done-bg` (`transparent`), `subagent-done-border` (`border-subtle`)
  - Stopped: `subagent-stopped` (`text-tertiary`), `subagent-stopped-bg` (`transparent`), `subagent-stopped-border` (`border-subtle`)
  - Failed: `subagent-failed` (`danger`), `subagent-failed-bg` (`transparent`), `subagent-failed-border` (`border-subtle`)
- **Selectors**: `[data-kettu-slot="subagent-result"]` with `[data-state="done" | "stopped" | "failed" | "running" | "waiting" | "pending"]`.

### 11. Status Dots

- **Value tokens**:
  - `status-dot-size` (`length`, `4..14`, default `6`)
  - `status-dot-radius` (`length`, `0..9999`, default `9999`)
  - `status-dot-halo` (`length`, `0..8`, default `3`)
- **Color tokens**: `status-dot-running` (`control-on`), `status-dot-active` (`send`), `status-dot-waiting` (`attention-dot`), `status-dot-done` (`success`), `status-dot-error` (`danger`), `status-dot-warning` (`warning`), `status-dot-idle` (`border-strong`), `status-dot-live` (`success`), `status-dot-unread` (`control-on`).
- **Selectors**: `[data-kettu-slot="status-dot"]` with `[data-status]` where applicable (`running`, `active`, `waiting`, `done`, `error`, `warning`, `idle`, `live`, `unread`).

### 12. Toasts

- **Value tokens**:
  - `elevation-toast` (`shadow`, default `0 0 0 1px rgb(0 0 0 / 8%), 0 2px 5px -1px rgb(0 0 0 / 7%), 0 12px 22px -8px rgb(0 0 0 / 9%), 0 26px 40px -20px rgb(0 0 0 / 16%)`). Without it, the cards above the last one of a stack leave the widest two layers out; a theme's own shadow is on every card.
  - `blur-surface` (`length`, `0..40`, default `0`)
- **Color tokens**: `toast` (fallback `bg-surface` when a theme defines `bg-surface`), `toast-foreground` (`text-primary`), `toast-success` (`success`), `toast-warning` (`warning`), `toast-info` (`info`), `toast-muted` (`text-tertiary`).
- **Selectors**: `[data-kettu-slot="toast"]` (with `[data-toast-placement="bottom" | "top"]`). Toasts show above every dialog. Themed toast CSS can never cover trust decisions: toasts sit below elevated inline trust cards on the page, and take the built-in theme over a trust dialog.

## Extended Color Tokens (Embedded Renderers and Interface Areas)

All color tokens live in `THEME_TOKENS` (`src/shared/themes.ts`) with light and dark defaults in `src/renderer/src/styles/tokens.css`. Every token below has a palette fallback or `color-mix()` derivation when omitted by a palette-only theme, so themes do not need to define these unless they want finer control. Mobile clients ignore newly added tokens they do not map and fall back to each platform's built-in values.

### Embedded Renderers

#### Terminal Search and Scrollbar

Mapped in `src/renderer/src/features/terminal/xterm-registry.ts` and `terminal-search.ts` alongside `terminal-background`, `terminal-foreground`, `terminal-cursor`, `terminal-selection`, and `ansi-*`.

| Token                         | Light Default      | Dark Default             | Palette Fallback when Omitted                                            |
| ----------------------------- | ------------------ | ------------------------ | ------------------------------------------------------------------------ |
| `terminal-selection-inactive` | `rgb(0 0 0 / 10%)` | `rgb(255 255 255 / 12%)` | `color-mix(in srgb, var(--terminal-selection) 45%, transparent)`         |
| `terminal-scrollbar`          | `rgb(0 0 0 / 16%)` | `rgb(255 255 255 / 18%)` | `color-mix(in srgb, var(--terminal-foreground) 18%, transparent)`        |
| `terminal-scrollbar-hover`    | `rgb(0 0 0 / 32%)` | `rgb(255 255 255 / 34%)` | `color-mix(in srgb, var(--terminal-foreground) 34%, transparent)`        |
| `terminal-scrollbar-active`   | `rgb(0 0 0 / 46%)` | `rgb(255 255 255 / 48%)` | `color-mix(in srgb, var(--terminal-foreground) 48%, transparent)`        |
| `terminal-match`              | `#fde68a`          | `#5c4814`                | `color-mix(in srgb, var(--ansi-yellow) 28%, var(--terminal-background))` |
| `terminal-match-fg`           | `#1c1917`          | `#fef3c7`                | `text-primary`                                                           |
| `terminal-match-active`       | `#f2581b`          | `#ff6a2b`                | `control-on`                                                             |
| `terminal-match-active-fg`    | `#ffffff`          | `#111113`                | `terminal-background`                                                    |

#### Mermaid Diagrams

Mapped in `src/renderer/src/features/session/markdown/mermaid-render.ts`.

| Token                    | Light Default | Dark Default | Palette Fallback when Omitted                                  |
| ------------------------ | ------------- | ------------ | -------------------------------------------------------------- |
| `diagram-node-bg`        | `#ffffff`     | `#202026`    | `bg-surface`                                                   |
| `diagram-node-border`    | `#d5dae3`     | `#34363f`    | `border-default`                                               |
| `diagram-primary-bg`     | `#eef4fe`     | `#1b2538`    | `color-mix(in srgb, var(--control-on) 12%, var(--bg-surface))` |
| `diagram-primary-border` | `#adc9f7`     | `#324d78`    | `color-mix(in srgb, var(--control-on) 38%, var(--bg-surface))` |
| `diagram-primary-ink`    | `#164999`     | `#9bc0fb`    | `text-primary`                                                 |
| `diagram-cluster-bg`     | `#f7f8fa`     | `#1a1b20`    | `bg-subtle`                                                    |
| `diagram-edge`           | `#9ca5b4`     | `#626977`    | `border-strong`                                                |
| `diagram-label-bg`       | `#ffffff`     | `#141416`    | `bg-app`                                                       |

#### Diff Viewer Overrides

Mapped to `@pierre/diffs` (`--diffs-*`) in `src/renderer/src/styles/globals.css` alongside `code-success`, `code-danger`, `diff-add`, `diff-add-word`, `diff-del`, and `diff-del-word` (the four `--diff-add*` / `--diff-del*` line and word tints now also re-derive from `code-success` and `code-danger` when omitted by an installed theme).

| Token               | Light Default           | Dark Default            | Palette Fallback when Omitted      |
| ------------------- | ----------------------- | ----------------------- | ---------------------------------- |
| `diff-bg`           | `var(--bg-code-block)`  | `var(--bg-code-block)`  | `bg-code-block`                    |
| `diff-modified`     | `#009fff`               | `#69b1ff`               | `control-on`                       |
| `diff-gutter-fg`    | `var(--syntax-comment)` | `var(--syntax-comment)` | `syntax-comment` (`text-tertiary`) |
| `diff-separator-bg` | `var(--bg-subtle)`      | `var(--bg-subtle)`      | `bg-subtle`                        |
| `diff-selection-bg` | `var(--selection)`      | `var(--selection)`      | `selection`                        |

#### Document and Word Preview

Mapped in `src/renderer/src/features/files/word-document.css`, PDF/sheet previews, and the artifact canvas.

| Token          | Light Default         | Dark Default            | Palette Fallback when Omitted                                                                                                |
| -------------- | --------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `canvas`       | `#ffffff`             | `#ffffff`               | Built-in paper (`#ffffff` unless explicitly overridden)                                                                      |
| `canvas-ink`   | `#000000`             | `#000000`               | Built-in ink (`#000000` unless explicitly overridden)                                                                        |
| `comment-mark` | `rgb(0 96 226 / 14%)` | `rgb(91 154 255 / 22%)` | `light-dark(color-mix(in srgb, var(--control-on) 14%, transparent), color-mix(in srgb, var(--control-on) 22%, transparent))` |

### Interface Areas

#### Menu Bar Tray Panel

Derived tray surfaces (`--tray-sheet`, hover/press states, hairlines, skeleton steps, and tooltips) follow these tokens automatically.

| Token           | Light Default | Dark Default | Palette Fallback when Omitted                                                                |
| --------------- | ------------- | ------------ | -------------------------------------------------------------------------------------------- |
| `tray-tile-bg`  | `#f3f6fa`     | `#212124`    | `light-dark(color-mix(in srgb, var(--bg-subtle) 65%, var(--bg-surface)), var(--bg-surface))` |
| `tray-ink`      | `#141a33`     | `#f4f4f5`    | `text-primary`                                                                               |
| `tray-accent`   | `#2f6fe4`     | `#6b9bff`    | `control-on`                                                                                 |
| `tray-fox`      | `#f2581b`     | `#ff6b2c`    | `send`                                                                                       |
| `tray-pos`      | `#1f9d63`     | `#3fbf86`    | `success`                                                                                    |
| `tray-danger`   | `#d8423b`     | `#f06e67`    | `danger`                                                                                     |
| `tray-warn-ink` | `#b4690e`     | `#fbbf24`    | `warning`                                                                                    |

#### Artifact Kinds

Each kind's `-tint` and `-glow` variables derive automatically from its primary kind token.

| Token           | Light Default | Dark Default | Palette Fallback when Omitted |
| --------------- | ------------- | ------------ | ----------------------------- |
| `kind-web`      | `#2d6e7e`     | `#6cc0d2`    | `ansi-cyan`                   |
| `kind-canvas`   | `#7653c9`     | `#a88beb`    | `ansi-magenta`                |
| `kind-document` | `#2f6bd1`     | `#7fa9f2`    | `ansi-blue`                   |
| `kind-slides`   | `#c65a14`     | `#f2a066`    | `attention`                   |
| `kind-sheet`    | `#1f7a4d`     | `#74cf9c`    | `success`                     |
| `kind-diagram`  | `#a8386b`     | `#ef93b8`    | `ansi-red`                    |

#### Diagram Artifacts

The colors a diagram's nodes, lanes and edges are named by. The defaults are those of an exported picture, in `src/shared/diagram/palette.ts`. Other parts of a diagram take the Mermaid tokens above.

| Token                 | Light Default | Dark Default | Palette Fallback when Omitted                                     |
| --------------------- | ------------- | ------------ | ----------------------------------------------------------------- |
| `diagram-gray-fill`   | `#f1f2f4`     | `#2b2c30`    | `color-mix(in srgb, var(--text-tertiary) 13%, var(--bg-surface))` |
| `diagram-gray-line`   | `#a4a8b0`     | `#6c6f77`    | `color-mix(in srgb, var(--text-tertiary) 62%, var(--bg-surface))` |
| `diagram-blue-fill`   | `#e8effb`     | `#1d2a40`    | `color-mix(in srgb, var(--ansi-blue) 13%, var(--bg-surface))`     |
| `diagram-blue-line`   | `#7fa5e6`     | `#4f78bd`    | `color-mix(in srgb, var(--ansi-blue) 62%, var(--bg-surface))`     |
| `diagram-green-fill`  | `#e6f2eb`     | `#1b3126`    | `color-mix(in srgb, var(--ansi-green) 13%, var(--bg-surface))`    |
| `diagram-green-line`  | `#74b494`     | `#458a67`    | `color-mix(in srgb, var(--ansi-green) 62%, var(--bg-surface))`    |
| `diagram-amber-fill`  | `#faf1dd`     | `#352b17`    | `color-mix(in srgb, var(--ansi-yellow) 13%, var(--bg-surface))`   |
| `diagram-amber-line`  | `#d3a94c`     | `#957431`    | `color-mix(in srgb, var(--ansi-yellow) 62%, var(--bg-surface))`   |
| `diagram-red-fill`    | `#f9e9e6`     | `#3a2320`    | `color-mix(in srgb, var(--ansi-red) 13%, var(--bg-surface))`      |
| `diagram-red-line`    | `#d98c80`     | `#a85d52`    | `color-mix(in srgb, var(--ansi-red) 62%, var(--bg-surface))`      |
| `diagram-violet-fill` | `#f0ebfa`     | `#2b2440`    | `color-mix(in srgb, var(--ansi-magenta) 13%, var(--bg-surface))`  |
| `diagram-violet-line` | `#a78fdd`     | `#7a62b5`    | `color-mix(in srgb, var(--ansi-magenta) 62%, var(--bg-surface))`  |

#### Bot Avatar Palettes

Each palette's `-bg` and `-fg` backing/monogram tokens derive automatically from its `-paper` token.

| Token                     | Default   | Palette Fallback when Omitted |
| ------------------------- | --------- | ----------------------------- |
| `bot-avatar-fox-paper`    | `#fa5615` | `attention-dot`               |
| `bot-avatar-slate-paper`  | `#5d6e84` | `text-tertiary`               |
| `bot-avatar-sage-paper`   | `#2e9e64` | `ansi-green`                  |
| `bot-avatar-indigo-paper` | `#4f5be6` | `ansi-blue`                   |
| `bot-avatar-amber-paper`  | `#f2a516` | `ansi-yellow`                 |
| `bot-avatar-rose-paper`   | `#e8457a` | `ansi-red`                    |
| `bot-avatar-cyan-paper`   | `#169cb8` | `ansi-cyan`                   |
| `bot-avatar-plum-paper`   | `#9455d0` | `ansi-magenta`                |

#### Agent Accent Dots and Project Icons

| Group               | Tokens                                                                                                                                                                        | Palette Fallbacks when Omitted                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Agent accent dots   | `agent-teal`, `agent-violet`, `agent-amber`, `agent-rose`, `agent-green`, `agent-slate`                                                                                       | `ansi-cyan`, `ansi-magenta`, `warning`, `danger`, `success`, `text-tertiary`                                                  |
| Project icon colors | `project-icon-red`, `project-icon-orange`, `project-icon-yellow`, `project-icon-green`, `project-icon-blue`, `project-icon-purple`, `project-icon-pink`, `project-icon-slate` | `ansi-red`, `attention-dot`, `ansi-yellow`, `ansi-green`, `ansi-blue`, `ansi-magenta`, `ansi-bright-magenta`, `text-tertiary` |
| Default folder icon | `project-folder-tab` (`#1a8cf0`), `project-folder-body` (`#45b6ff`)                                                                                                           | `ansi-blue`, `color-mix(in srgb, var(--project-folder-tab) 74%, var(--canvas))`                                               |

#### Panes, Onboarding, Composer Effort, and Semantic Fills

| Token                    | Light Default | Dark Default | Palette Fallback when Omitted                                                                                                   |
| ------------------------ | ------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `pane-agent`             | `#f2581b`     | `#ff6a2b`    | `send`                                                                                                                          |
| `pane-asks`              | `#a855f7`     | `#c084fc`    | `merged`                                                                                                                        |
| `pane-you`               | `#0ea5e9`     | `#38bdf8`    | `info`                                                                                                                          |
| `onboarding-sky-top`     | `#e3ecf8`     | `#0b1122`    | `light-dark(color-mix(in srgb, var(--info) 16%, var(--bg-app)), color-mix(in srgb, var(--info) 12%, var(--bg-sidebar)))`        |
| `onboarding-sky-low`     | `#e6ebf2`     | `#13151b`    | `light-dark(color-mix(in srgb, var(--bg-subtle) 65%, var(--bg-app)), color-mix(in srgb, var(--bg-sidebar) 60%, var(--bg-app)))` |
| `composer-ultra-text`    | `#7c3aed`     | `#a78bfa`    | `ansi-magenta`                                                                                                                  |
| `destructive-foreground` | `#ffffff`     | `#121213`    | `bg-surface`                                                                                                                    |
| `on-fill`                | `#ffffff`     | `#ffffff`    | Built-in `#ffffff` unless explicitly overridden                                                                                 |

#### Plan Limits and Usage Meters (Palette Fallbacks)

Existing tokens `limit-ok`, `limit-warn`, `limit-bad`, `usage-green`, `usage-blue`, `usage-orange`, and `usage-red` now inherit from `info`, `warning`, `danger`, `success`, `info`, `attention-dot`, and `danger` respectively when omitted by a palette-only theme, and all `--plan-wave-*` liquid meters derive from them.

## Stable DOM Selectors

Theme stylesheets should target these documented `data-kettu-region`, `data-kettu-pane`, and `data-kettu-slot` attributes rather than internal layout classes.

- **Naming**: All region, pane, and slot names are kebab-case.
- **Plugin content slot prefix**: Content slots contributed by plugins are named `<region>.<kind>` (for example `sidebar.page`, `side-panel.pane`, `topbar.action`), so every region that hosts plugin content uses that exact prefix as its `data-kettu-region` name.

### Main Regions (`data-kettu-region`)

| Selector                                | Area                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| `[data-kettu-region="app"]`             | Root window container                                                                |
| `[data-kettu-region="workbench"]`       | Main shell frame containing sidebar and sheets                                       |
| `[data-kettu-region="sidebar"]`         | Left navigation and session list sidebar (classic and activity bar styles)           |
| `[data-kettu-region="activity-bar"]`    | Vertical icon rail at the left edge of the sidebar when the activity bar style is on |
| `[data-kettu-region="main"]`            | Main sheet frame beside the sidebar                                                  |
| `[data-kettu-region="sheet"]`           | Individual workbench sheet or split pane                                             |
| `[data-kettu-region="topbar"]`          | Top bar header inside a sheet or page                                                |
| `[data-kettu-region="thread"]`          | Session message thread scroller                                                      |
| `[data-kettu-region="composer"]`        | Prompt composer container                                                            |
| `[data-kettu-region="side-panel"]`      | Right side panel (and Bot workbench browser/swarm drawers)                           |
| `[data-kettu-region="bottom-dock"]`     | Bottom-docked terminal sheet                                                         |
| `[data-kettu-region="settings"]`        | Settings modal container                                                             |
| `[data-kettu-region="settings-nav"]`    | Settings left navigation rail                                                        |
| `[data-kettu-region="settings-body"]`   | Settings active section scroller                                                     |
| `[data-kettu-region="overview"]`        | Inbox page (keeps the `overview` region id for theme compatibility)                  |
| `[data-kettu-region="usage"]`           | Usage and Plan Limits page                                                           |
| `[data-kettu-region="routines"]`        | Routines list, routine detail, and new routine pages                                 |
| `[data-kettu-region="artifacts"]`       | Artifacts directory and Recently deleted page                                        |
| `[data-kettu-region="artifact"]`        | Full-page artifact viewer                                                            |
| `[data-kettu-region="marketplace"]`     | Marketplace directory, item listings, installed, updates, and publisher pages        |
| `[data-kettu-region="bot"]`             | Bot workbench and New Bot pages                                                      |
| `[data-kettu-region="task"]`            | Task flowchart and timeline workbench                                                |
| `[data-kettu-region="workflow-editor"]` | Visual and YAML workflow editor                                                      |
| `[data-kettu-region="remote-desktop"]`  | Remote Desktop hub and remote screen viewer                                          |
| `[data-kettu-region="launch"]`          | Launch placeholder and startup retry state                                           |
| `[data-kettu-region="new"]`             | New session start screen                                                             |
| `[data-kettu-region="onboarding"]`      | First-run onboarding overlay                                                         |
| `[data-kettu-region="tray"]`            | Menu bar panel root container                                                        |
| `[data-kettu-region="search"]`          | Global search palette popup                                                          |

### Side-Panel Panes (`data-kettu-pane`)

Each side-panel pane kind exposes a `data-kettu-pane` attribute on `[data-kettu-region="side-panel"]` (and on standalone docks/rails where a pane can detach: `[data-kettu-region="bottom-dock"]` for `terminal`, the floating board rail for `board`, and Bot workbench drawers for `browser` and `swarm`).

| Selector                        | Pane                                                         |
| ------------------------------- | ------------------------------------------------------------ |
| `[data-kettu-pane="files"]`     | Files workspace (tree, open file tabs, editor, and previews) |
| `[data-kettu-pane="diff"]`      | Diff document tab                                            |
| `[data-kettu-pane="git"]`       | Git changes, commits, stashes, and pull requests pane        |
| `[data-kettu-pane="git-graph"]` | Git branch graph pane                                        |
| `[data-kettu-pane="terminal"]`  | Integrated terminal pane (side panel and bottom dock)        |
| `[data-kettu-pane="browser"]`   | In-app browser pane (side panel and Bot browser drawer)      |
| `[data-kettu-pane="board"]`     | Session board (side panel and floating rail)                 |
| `[data-kettu-pane="artifacts"]` | Session and project artifacts list pane                      |
| `[data-kettu-pane="artifact"]`  | Artifact viewer opened in the side panel                     |
| `[data-kettu-pane="swarm"]`     | Swarm lanes and board pane (side panel and Bot swarm drawer) |
| `[data-kettu-pane="side-chat"]` | Side chat window                                             |
| `[data-kettu-pane="requests"]`  | Requests inspector pane                                      |
| `[data-kettu-pane="devices"]`   | Devices simulator and emulator pane                          |
| `[data-kettu-pane="computer"]`  | Computer use live window pane                                |
| `[data-kettu-pane="plugin"]`    | Plugin-contributed side-panel pane                           |
| `[data-kettu-pane="surfaces"]`  | Side-panel surface chooser when no tab is selected           |

### Component Slots (`data-kettu-slot`)

| Selector                                     | Component                                                               | State Attributes                                                                                 |
| -------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `[data-kettu-slot="message-user"]`           | User turn wrapper                                                       | -                                                                                                |
| `[data-kettu-slot="message-user-bubble"]`    | User message bubble                                                     | `[data-run-notice]`                                                                              |
| `[data-kettu-slot="message-agent"]`          | Agent reply container                                                   | `[data-entry-id]`                                                                                |
| `[data-kettu-slot="link"]`                   | Inline web or file link in replies                                      | -                                                                                                |
| `[data-kettu-slot="link-icon"]`              | Site icon tile inside a link                                            | `[data-local]`                                                                                   |
| `[data-kettu-slot="code-block"]`             | Code block or command bar frame                                         | `[data-transcript]`, `[data-run]`                                                                |
| `[data-kettu-slot="code-block-header"]`      | Code block header bar                                                   | -                                                                                                |
| `[data-kettu-slot="composer-tray"]`          | Expandable tray above the composer                                      | `[data-open]`, `[data-alone]`                                                                    |
| `[data-kettu-slot="composer-send"]`          | Composer send, queue, or stop button                                    | `[data-stop]`, `[aria-busy="true"]`                                                              |
| `[data-kettu-slot="composer-stash-trigger"]` | Prompt stash button in the composer toolbar, which opens its menu       | `[data-popup-open]`, `[data-count]`                                                              |
| `[data-kettu-slot="composer-stash-save"]`    | Stash draft button, shown while the composer holds something            | `[disabled]`                                                                                     |
| `[data-kettu-slot="sidebar-item"]`           | Sidebar navigation, activity bar, folder, bot, task, or session button  | `[aria-current="page"]`, `[data-multi-selected]`                                                 |
| `[data-kettu-slot="sidebar-group"]`          | Sidebar section heading or collapsible view header                      | -                                                                                                |
| `[data-kettu-slot="user-action"]`            | Sidebar Settings action button (classic footer and activity bar)        | `[aria-current="page"]`                                                                          |
| `[data-kettu-slot="session-row"]`            | Sidebar session, task, or bot work group row wrapper                    | `[data-indent]`, `[data-menu]`, `[data-has-badges]`, `[data-badge-open]`                         |
| `[data-kettu-slot="row-badge"]`              | Session row inline badge (worktree, PR, subagent, host, folder, draft)  | `[data-worktree-mark]`, `[data-pr-badge]`, `[data-subagent-badge]`, `[data-host-pill]`           |
| `[data-kettu-slot="tabs"]`                   | Tab bar or segmented tab list                                           | `[data-variant]`                                                                                 |
| `[data-kettu-slot="tab"]`                    | Individual tab button or surface tab                                    | `[data-selected]`, `[data-active]`, `[aria-selected="true"]`                                     |
| `[data-kettu-slot="button"]`                 | Button primitive                                                        | `[data-variant]`, `[data-size]`                                                                  |
| `[data-kettu-slot="input"]`                  | Text input primitive and Settings inputs                                | `[disabled]`, `[aria-invalid="true"]`                                                            |
| `[data-kettu-slot="textarea"]`               | Multi-line textarea primitive                                           | `[disabled]`, `[aria-invalid="true"]`                                                            |
| `[data-kettu-slot="select"]`                 | Select trigger button (UI primitive, Settings, and Routines)            | `[data-variant]`, `[data-size]`, `[data-popup-open]`, `[aria-expanded="true"]`                   |
| `[data-kettu-slot="checkbox"]`               | Checkbox primitive                                                      | `[data-checked]`, `[data-unchecked]`, `[data-indeterminate]`, `[data-disabled]`                  |
| `[data-kettu-slot="radio"]`                  | Radio item or radio option tile                                         | `[data-variant="tile"]`, `[data-checked]`, `[data-unchecked]`, `[data-disabled]`                 |
| `[data-kettu-slot="switch"]`                 | Toggle switch track (UI primitive, Settings, and Routines)              | `[data-checked]`, `[data-unchecked]`, `[aria-checked]`, `[data-size]`                            |
| `[data-kettu-slot="switch-thumb"]`           | Toggle switch thumb                                                     | -                                                                                                |
| `[data-kettu-slot="card"]`                   | Card primitive, Settings row group cards, and plan quota cards          | `[data-variant]`, `[data-size]`                                                                  |
| `[data-kettu-slot="badge"]`                  | Badge primitive and Settings status pills                               | `[data-variant]`, `[data-tone]`                                                                  |
| `[data-kettu-slot="empty"]`                  | Empty state container (UI primitive and side-panel empty state)         | -                                                                                                |
| `[data-kettu-slot="avatar"]`                 | Avatar primitive and Bot squircle avatar                                | `[data-size]`                                                                                    |
| `[data-kettu-slot="callout"]`                | Inline alert, notice, or callout banner                                 | `[data-variant]`, `[data-tone]`                                                                  |
| `[data-kettu-slot="progress"]`               | Progress bar and Settings quota meter                                   | `[data-tone]`                                                                                    |
| `[data-kettu-slot="skeleton"]`               | Skeleton loading placeholder                                            | -                                                                                                |
| `[data-kettu-slot="kbd"]`                    | Keyboard shortcut key cap                                               | `[data-variant]`                                                                                 |
| `[data-kettu-slot="menu-item"]`              | Dropdown, context, select, combobox, and shell menu item                | `[data-variant]`, `[data-highlighted]`, `[data-checked]`, `[data-disabled]`                      |
| `[data-kettu-slot="scrollbar"]`              | Custom ScrollArea bar track                                             | `[data-orientation]`                                                                             |
| `[data-kettu-slot="scrollbar-thumb"]`        | Custom ScrollArea thumb                                                 | -                                                                                                |
| `[data-kettu-slot="subagent-result"]`        | Subagent progress card or ended row                                     | `[data-state="done" \| "stopped" \| "failed" \| "running" \| "waiting" \| "pending"]`            |
| `[data-kettu-slot="status-dot"]`             | Status indicator dot                                                    | `[data-status]`, `[data-tone]`                                                                   |
| `[data-kettu-slot="file-tree-row"]`          | File tree row (single-root, multi-root, and external symlink rows)      | `[aria-selected="true"]`, `[aria-expanded]`, `[aria-current]`, `[data-chosen]`, `[data-ignored]` |
| `[data-kettu-slot="diff-view"]`              | Diff container (Files diff tab, Bot diff dialog, and inline diffs)      | -                                                                                                |
| `[data-kettu-slot="git-change-row"]`         | Git changed-file row (Git pane, branch graph commit files, and popover) | `[data-expanded]`, `[aria-current]`                                                              |
| `[data-kettu-slot="marketplace-card"]`       | Marketplace item, featured, search hit, theme, and avatar pack cards    | -                                                                                                |
| `[data-kettu-slot="artifact-card"]`          | Artifact grid tile, thread artifact card, and starter cards             | `[data-kind]`, `[data-form]`, `[data-open]`, `[data-selected]`, `[data-gone]`                    |
| `[data-kettu-slot="usage-chart"]`            | Usage page chart and summary metric sections                            | -                                                                                                |
| `[data-kettu-slot="overview-card"]`          | Retired (Overview was replaced by Inbox; no longer rendered)            | —                                                                                                |
| `[data-kettu-slot="dialog"]`                 | Dialog or non-trust AlertDialog popup surface                           | -                                                                                                |
| `[data-kettu-slot="popover"]`                | Popover, menu, select, combobox, or hover card popup                    | -                                                                                                |
| `[data-kettu-slot="tooltip"]`                | Tooltip popup                                                           | -                                                                                                |
| `[data-kettu-slot="toast"]`                  | Toast stack container                                                   | `[data-toast-placement="bottom" \| "top"]`                                                       |

### Section and Setting Row Attributes (`data-section`, `data-setting-row`)

In addition to `data-kettu-*`, these scoped attributes identify named sections and individual settings rows:

| Attribute / Selector                                                | Scope and Values                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[data-kettu-region="settings-body"] [data-section="<id>"]`         | Active Settings section body (`general`, `appearance`, `conversation`, `notifications`, `shortcuts`, `account`, `browser`, `remote`, `agents`, `roles`, `harnesses`, `providers`, `memory`, `workflows`, `bots`, `devtools`, `permissions`, `artifacts`, `usage`, `migration`, `storage`, `advanced`, `updates`, `about`). |
| `[data-kettu-slot="composer-tray"] [data-section="<id>"]`           | Composer tray section (`inter-session-queue`, `live`, `ssh-forwards`, `swarm-worker`).                                                                                                                                                                                                                                     |
| `[data-kettu-pane="board"] [data-section="<id>"]`                   | Session board section (`git`, `agents`, `terminals`, `status`, `artifacts`).                                                                                                                                                                                                                                               |
| `[data-kettu-region="settings-body"] [data-setting-row="<row-id>"]` | Individual Settings row, row group card, or item page header identified by its stable catalog row ID (such as `storage`, `github`, `environment`, `font-<role>-cjk`, `providers-<layer>`).                                                                                                                                 |

### Example Theme CSS

```css
/* Sharp-cornered, low-motion workspace with custom user bubbles and link icons. */
:root {
  --radius: 2px;
  --motion-scale: 0.5;
  --link-underline: hover;
  --message-user-radius: 4px;
  --message-user-border-width: 1px;
  --switch-radius: 9999px;
}

[data-kettu-slot='subagent-result'][data-state='failed'] {
  border-left: 2px solid var(--subagent-failed);
}
```

## Measuring a Theme

[`tools/theme-bench`](../tools/theme-bench/README.md) runs the same work in an installed Kettu with the built-in theme and with yours, and shows what yours adds at rest, while typing, opening sessions, streaming and scrolling. It names the slowest selectors and lists the usual causes. It is one file without dependencies:

```sh
node tools/theme-bench/run.mjs path/to/my-theme
```

## Selector Renames and Changelog

Any change to a documented `data-kettu-region`, `data-kettu-pane`, or `data-kettu-slot` name, or its state attribute values, must be recorded here alongside the release that changes it.

- **Prompt stash menu**: The `stash` section of `composer-tray` is gone; the stash opens as a menu from `composer-stash-trigger`, which now carries `[data-popup-open]` and `[data-count]` in place of `[disabled]`. Added `composer-stash-save` for the button that stashes the draft.
- **Full view, pane, and component selector coverage**: Added `data-kettu-region` for main views and chrome (`overview`, `usage`, `routines`, `artifacts`, `artifact`, `marketplace`, `bot`, `task`, `workflow-editor`, `remote-desktop`, `launch`, `new`, `activity-bar`, `onboarding`, `tray`, `search`); added `data-kettu-pane` for every side-panel pane kind (`files`, `diff`, `git`, `git-graph`, `terminal`, `browser`, `board`, `artifacts`, `artifact`, `swarm`, `side-chat`, `requests`, `devices`, `computer`, `plugin`, `surfaces`); added `data-kettu-slot` for shared primitives and feature components (`input`, `textarea`, `select`, `checkbox`, `radio`, `card`, `badge`, `empty`, `avatar`, `callout`, `progress`, `skeleton`, `kbd`, `menu-item`, `session-row`, `row-badge`, `file-tree-row`, `diff-view`, `git-change-row`, `marketplace-card`, `artifact-card`, `usage-chart`, `overview-card`); and documented existing `user-action`, `composer-stash-trigger`, `data-section`, and `data-setting-row` attributes plus the `<region>.<kind>` plugin content slot prefix rule.
- **Initial stable contract**: Introduced `data-kettu-region` (`app`, `workbench`, `sidebar`, `main`, `sheet`, `topbar`, `thread`, `composer`, `side-panel`, `bottom-dock`, `settings`, `settings-nav`, `settings-body`) and `data-kettu-slot` (`message-user`, `message-user-bubble`, `message-agent`, `link`, `link-icon`, `code-block`, `code-block-header`, `composer-tray`, `composer-send`, `sidebar-item`, `sidebar-group`, `tabs`, `tab`, `button`, `switch`, `switch-thumb`, `scrollbar`, `scrollbar-thumb`, `subagent-result`, `status-dot`, `dialog`, `popover`, `tooltip`, `toast`).
