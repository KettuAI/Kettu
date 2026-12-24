import { CommandMenu, defaultGroups, type CommandGroup } from "./command-menu";

/** The Command Menu of an App Shell without a search of its own, with the shell's pages in it. */
export default function ShellCommandMenu({ goTo, onRun, onClose }: { goTo: CommandGroup; onRun: (id: string) => void; onClose: () => void }) {
  return <CommandMenu groups={defaultGroups.map((group) => (group.id === "go" ? goTo : group))} autoFocus onClose={onClose} onRun={onRun} />;
}
