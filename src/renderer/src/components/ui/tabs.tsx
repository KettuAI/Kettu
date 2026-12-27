import { Tabs as TabsPrimitive } from '@base-ui/react/tabs'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from 'cn'

function Tabs({ className, orientation = 'horizontal', ...props }: TabsPrimitive.Root.Props) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      data-orientation={orientation}
      className={cn('group/tabs flex gap-2 data-horizontal:flex-col', className)}
      {...props}
    />
  )
}

const tabsListVariants = cva(
  'group/tabs-list inline-flex w-fit items-center justify-center rounded-lg p-[3px] text-muted-foreground group-data-horizontal/tabs:h-(--button-height) group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col data-[variant=line]:rounded-none',
  {
    variants: {
      variant: {
        // The segmented control's look: a quiet 30 px track, the chosen tab raised on it.
        default:
          'gap-0.5 rounded-tile bg-(--tab-track-bg) p-0.5 shadow-[inset_0_0_0_var(--hairline)_var(--segment-track-border)] group-data-horizontal/tabs:h-[calc(var(--tab-height)+2px)]',
        line: 'gap-1 bg-transparent',
        // A menu's rail of rows, as in New session's agent menu.
        rail: 'w-full gap-0.5 rounded-none bg-transparent p-0',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

function TabsList({
  className,
  variant = 'default',
  ...props
}: TabsPrimitive.List.Props & VariantProps<typeof tabsListVariants>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      data-kettu-slot="tabs"
      data-variant={variant}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    />
  )
}

function TabsTrigger({ className, ...props }: TabsPrimitive.Tab.Props) {
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-trigger"
      data-kettu-slot="tab"
      className={cn(
        "relative inline-flex h-full flex-1 items-center justify-center gap-1.5 rounded-md border border-transparent px-2.75 py-0.5 text-hint font-normal whitespace-nowrap text-(--segment-text) transition-[color,background-color,border-color,box-shadow,opacity] group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start hover:text-(--segment-text-hover) focus-ring focus-visible:border-strong disabled:pointer-events-none disabled:opacity-40 aria-disabled:pointer-events-none aria-disabled:opacity-40 group-data-[variant=default]/tabs-list:data-active:bg-segment-thumb group-data-[variant=default]/tabs-list:data-active:font-medium group-data-[variant=default]/tabs-list:data-active:text-(--segment-text-active) group-data-[variant=default]/tabs-list:data-active:shadow-segment group-data-[variant=line]/tabs-list:data-active:text-(--segment-text-active) group-data-[variant=line]/tabs-list:data-active:shadow-none [&_[data-icon=inline-end]]:-mr-1.75 [&_[data-icon=inline-start]]:-ml-1.75 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        'group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-active:bg-transparent dark:group-data-[variant=line]/tabs-list:data-active:border-transparent dark:group-data-[variant=line]/tabs-list:data-active:bg-transparent',
        'group-data-[variant=rail]/tabs-list:h-auto group-data-[variant=rail]/tabs-list:min-h-row group-data-[variant=rail]/tabs-list:flex-none group-data-[variant=rail]/tabs-list:rounded-lg group-data-[variant=rail]/tabs-list:border-0 group-data-[variant=rail]/tabs-list:px-2 group-data-[variant=rail]/tabs-list:py-1 group-data-[variant=rail]/tabs-list:text-ui group-data-[variant=rail]/tabs-list:font-normal group-data-[variant=rail]/tabs-list:text-foreground dark:group-data-[variant=rail]/tabs-list:text-foreground group-data-[variant=rail]/tabs-list:transition-colors group-data-[variant=rail]/tabs-list:hover:bg-accent group-data-[variant=rail]/tabs-list:data-active:bg-accent group-data-[variant=rail]/tabs-list:data-active:shadow-none dark:group-data-[variant=rail]/tabs-list:data-active:border-transparent dark:group-data-[variant=rail]/tabs-list:data-active:bg-accent group-data-[variant=rail]/tabs-list:focus-visible:-outline-offset-2',
        'after:absolute after:bg-(--tab-indicator) after:opacity-0 after:transition-opacity group-data-horizontal/tabs:after:inset-x-0 group-data-horizontal/tabs:after:bottom-[-5px] group-data-horizontal/tabs:after:h-0.5 group-data-vertical/tabs:after:inset-y-0 group-data-vertical/tabs:after:-right-1 group-data-vertical/tabs:after:w-0.5 group-data-[variant=line]/tabs-list:data-active:after:opacity-100',
        className,
      )}
      {...props}
    />
  )
}

function TabsContent({ className, ...props }: TabsPrimitive.Panel.Props) {
  return (
    <TabsPrimitive.Panel
      data-slot="tabs-content"
      className={cn('flex-1 text-sm outline-none', className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants }
