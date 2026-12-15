// Starter role templates shared between the empty-state picker and Settings › Roles.

export type RoleStarterTemplateKey = 'reviewer' | 'architect' | 'translator'

export interface RoleStarterTemplate {
  key: RoleStarterTemplateKey
  slug: string
  titleKey: `roles.templates.${RoleStarterTemplateKey}.title`
  descriptionKey: `roles.templates.${RoleStarterTemplateKey}.description`
  instructionsKey: `roles.templates.${RoleStarterTemplateKey}.instructions`
}

export const ROLE_STARTER_TEMPLATES: readonly RoleStarterTemplate[] = [
  {
    key: 'reviewer',
    slug: 'code-reviewer',
    titleKey: 'roles.templates.reviewer.title',
    descriptionKey: 'roles.templates.reviewer.description',
    instructionsKey: 'roles.templates.reviewer.instructions',
  },
  {
    key: 'architect',
    slug: 'architect',
    titleKey: 'roles.templates.architect.title',
    descriptionKey: 'roles.templates.architect.description',
    instructionsKey: 'roles.templates.architect.instructions',
  },
  {
    key: 'translator',
    slug: 'translator',
    titleKey: 'roles.templates.translator.title',
    descriptionKey: 'roles.templates.translator.description',
    instructionsKey: 'roles.templates.translator.instructions',
  },
] as const

export const ROLE_EDITOR_ITEM_NEW = 'new'
export const ROLE_EDITOR_ITEM_TEMPLATE_PREFIX = 'template:'
export const ROLE_EDITOR_ITEM_EDIT_PREFIX = 'edit:'
export const ROLE_EDITOR_ITEM_COPY_PREFIX = 'copy:'

export function roleTemplateItem(key: RoleStarterTemplateKey): string {
  return `${ROLE_EDITOR_ITEM_TEMPLATE_PREFIX}${key}`
}

export function roleEditItem(slug: string): string {
  return `${ROLE_EDITOR_ITEM_EDIT_PREFIX}${slug}`
}

export function roleCopyItem(ref: string): string {
  return `${ROLE_EDITOR_ITEM_COPY_PREFIX}${ref}`
}
