import type { ScopeQuery } from "@orcai/sdk/types";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  Download,
  Plus,
  Search,
  ToggleLeft,
  ToggleRight,
  Upload,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api, type SkillFull, type SkillRefContent, type SkillSource } from "@/api/client";
import { CodeEditor } from "@/components/CodeEditor";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { SendToOrcButton } from "@/components/connect/SendToOrc";
import { DetailField } from "@/components/DetailField";
import { DocumentTabs } from "@/components/DocumentTabs";
import { confirmDocumentClose, DocumentWorkspace } from "@/components/DocumentWorkspace";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { ExportSkillsDialog } from "@/components/ExportSkillsDialog";
import { HelpPopover } from "@/components/HelpPopover";
import { ImportLocalSkillsDialog } from "@/components/ImportLocalSkillsDialog";
import { ImportSkillDialog } from "@/components/ImportSkillDialog";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { ResponsiveFilters } from "@/components/ResponsiveFilters";
import { SkillHistoryPanel } from "@/components/SkillHistoryPanel";
import { SkillSync } from "@/components/SkillSync";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ViewHeader } from "@/components/ViewHeader";
import { useDetailRoute } from "@/hooks/useDetailRoute";
import { useListSelection } from "@/hooks/useListSelection";
import { useBreakpoint } from "@/hooks/useMediaQuery";
import { useProjectScope } from "@/hooks/useProjectScope";
import { useProjects } from "@/hooks/useProjects";
import {
  useCreateSkill,
  useSetSkillVisibility,
  useSkill,
  useSkills,
  useSkillVisibility,
} from "@/hooks/useSkills";
import { applyBulkAction } from "@/lib/bulk-actions";
import { readPrimitiveFolder } from "@/lib/primitive-files";
import { useViewParam } from "@/lib/view-params";

type SourceFilter = "all" | "builtin" | "user";
type RepositorySort = "default" | "asc" | "desc";

const REPOSITORY_SORT_ORDER: Record<RepositorySort, "none" | "ascending" | "descending"> = {
  default: "none",
  asc: "ascending",
  desc: "descending",
};
const REPOSITORY_SORT_ICONS = { default: ArrowUpDown, asc: ArrowUp, desc: ArrowDown };

const SOURCE_FILTERS: Array<{ value: SourceFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "builtin", label: "Built-in" },
  { value: "user", label: "User" },
];

type BulkSkillAction = "sync" | "delete" | "hide" | "show";

const BULK_DONE: Record<BulkSkillAction, string> = {
  sync: "synced",
  delete: "deleted",
  hide: "hidden",
  show: "shown",
};

const SOURCE_COLORS: Record<SkillSource, string> = {
  builtin: "text-muted-foreground",
  user: "text-muted-foreground",
};

export default function Skills({ projectId }: { projectId: string }) {
  const desktop = useBreakpoint("xl");
  const project = useProjectScope(projectId);
  const { data: projects } = useProjects();
  const [multiselect, setMultiselect] = useState(false);
  const scope: ScopeQuery =
    project === "all" || project === "unassigned" ? { scope: "global" } : { project_id: project };
  const listScope = project === "all" ? { scope: "all" as const } : scope;
  const [query, setQuery] = useViewParam<string>("skillQuery", "");
  const [searchInput, setSearchInput] = useState(query);
  const [sourceFilter, setSourceFilter] = useViewParam<SourceFilter>("source", "all", [
    "all",
    "builtin",
    "user",
  ]);
  const [repositorySort, setRepositorySort] = useViewParam<RepositorySort>(
    "skillRepositorySort",
    "default",
    ["default", "asc", "desc"],
  );
  const RepositorySortIcon = REPOSITORY_SORT_ICONS[repositorySort];
  useEffect(() => setSearchInput(query), [query]);
  const queryWriter = useRef(setQuery);
  queryWriter.current = setQuery;
  useEffect(() => {
    if (searchInput === query) return;
    const timer = window.setTimeout(() => queryWriter.current(searchInput, { replace: true }), 250);
    return () => window.clearTimeout(timer);
  }, [searchInput, query]);
  const {
    selectedId: selectedSkill,
    openDetail: openSkillDetail,
    closeDetail: closeSkillDetail,
  } = useDetailRoute("/skills", "skillName");
  const [creating, setCreating] = useState(false);
  const [importingRepository, setImportingRepository] = useState(false);
  const [importingLocal, setImportingLocal] = useState(false);
  const [exportingNative, setExportingNative] = useState(false);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const visibility = useSkillVisibility();
  const setVisibility = useSetSkillVisibility();
  const pageScope = JSON.stringify([project, query, sourceFilter]);
  const [page, setPage] = useState({ scope: pageScope, offset: 0 });
  const offset = page.scope === pageScope ? page.offset : 0;

  const {
    data: library,
    isLoading,
    error,
    refetch,
  } = useSkills({
    ...listScope,
    q: query || undefined,
    source: sourceFilter === "all" ? undefined : sourceFilter,
    include_hidden: true,
    limit: 30,
    offset,
  });
  const skills = library?.skills;
  const searchPending = searchInput !== query;
  const skillScope = (skill: NonNullable<typeof skills>[number]) =>
    skill.project_ids?.length
      ? skill.project_ids
          .map((id) => projects?.find((item) => item.id === id)?.name ?? id)
          .join(", ")
      : "Global";
  const queryClient = useQueryClient();
  const userSkills = (skills ?? []).filter((skill) => skill.source === "user");
  const origins = useQueries({
    queries: userSkills.map((skill) => ({
      queryKey: ["skill-origin", skill.name],
      queryFn: () => api.skills.origin(skill.name),
    })),
  });
  const importedNames = userSkills
    .filter((_, index) => Boolean(origins[index]?.data))
    .map((skill) => skill.name);
  const repositoryByName = new Map(
    userSkills.map((skill, index) => [skill.name, origins[index]?.data?.repository]),
  );
  const displayedSkills = [...(skills ?? [])];
  if (!query && repositorySort !== "default") {
    displayedSkills.sort((left, right) => {
      const leftRepository = repositoryByName.get(left.name);
      const rightRepository = repositoryByName.get(right.name);
      if (!leftRepository && rightRepository) return 1;
      if (leftRepository && !rightRepository) return -1;
      const compared = (leftRepository ?? "").localeCompare(rightRepository ?? "", undefined, {
        sensitivity: "base",
      });
      if (compared) return repositorySort === "asc" ? compared : -compared;
      return left.name.localeCompare(right.name);
    });
  }
  const selectionScope = JSON.stringify([project, query, searchInput, sourceFilter, offset]);
  const currentScope = useRef(selectionScope);
  currentScope.current = selectionScope;
  const selection = useListSelection(
    (skills ?? []).map((skill) => skill.name),
    selectionScope,
  );
  const selectedSkills = (skills ?? []).filter((skill) =>
    selection.selectedIds.includes(skill.name),
  );
  const selectedImported = selectedSkills.filter((skill) => importedNames.includes(skill.name));
  const selectedUser = selectedSkills.filter((skill) => skill.source === "user");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const bulk = useMutation({
    mutationFn: async ({
      action,
      names,
      scope,
    }: {
      action: BulkSkillAction;
      names: string[];
      scope: string;
    }) => {
      if (action === "hide" || action === "show") {
        const hidden = new Set(visibility.data?.hidden_skills ?? []);
        const builtins = new Set(visibility.data?.hidden_builtins ?? []);
        for (const name of names) {
          if (action === "hide") hidden.add(name);
          else {
            hidden.delete(name);
            builtins.delete(name);
          }
        }
        await setVisibility.mutateAsync({
          hidden_skills: [...hidden],
          hidden_builtins: [...builtins],
          ...(action === "show" ? { turn_on: names } : {}),
        });
        return { action, scope, succeeded: names, failed: [] };
      }
      return {
        action,
        scope,
        ...(await applyBulkAction(names, async (name) => {
          if (action === "delete") return api.skills.delete(name);
          const result = await api.skills.sync(name);
          if (!result.applied)
            throw new Error(
              `Conflicts: ${result.conflicts.join(", ")}. Open this skill to review.`,
            );
        })),
      };
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["skills"] }),
        queryClient.invalidateQueries({ queryKey: ["skill"] }),
        queryClient.invalidateQueries({ queryKey: ["skill-origin"] }),
      ]);
    },
  });
  const bulkResult = bulk.data?.scope === selectionScope ? bulk.data : undefined;
  async function runBulk(action: BulkSkillAction, names: string[]): Promise<void> {
    const result = await bulk.mutateAsync({ action, names, scope: selectionScope });
    if (result.scope === currentScope.current)
      selection.select(result.failed.map((item) => item.id));
  }

  if (error) return <ErrorState message={(error as Error).message} onRetry={() => refetch()} />;

  const discoveryControl = (skill: (typeof displayedSkills)[number], compact = false) => (
    <button
      type="button"
      role="switch"
      aria-label={`${skill.name} visible to agents`}
      aria-checked={!skill.discovery_hidden}
      data-testid={`skill-visibility-${skill.name}`}
      disabled={!visibility.data || setVisibility.isPending}
      className={
        compact
          ? "inline-flex size-11 shrink-0 items-center justify-center rounded-md text-primary hover:bg-surface disabled:opacity-50"
          : "inline-flex min-h-11 items-center gap-2 text-xs text-primary disabled:opacity-50"
      }
      title={
        skill.off
          ? "Received from another ORC and switched off. Read it, then turn it on."
          : skill.discovery_hidden
            ? "Hidden from agent discovery. Still loadable by name and in flows."
            : "Hide from agent discovery"
      }
      onClick={() => {
        const hidden = new Set(visibility.data?.hidden_skills ?? []);
        const builtins = new Set(visibility.data?.hidden_builtins ?? []);
        if (skill.discovery_hidden) {
          hidden.delete(skill.name);
          builtins.delete(skill.name);
        } else hidden.add(skill.name);
        setVisibility.mutate({
          hidden_skills: [...hidden],
          hidden_builtins: [...builtins],
          ...(skill.off ? { turn_on: [skill.name] } : {}),
        });
      }}
    >
      {skill.discovery_hidden ? (
        <ToggleLeft size={22} aria-hidden="true" className="text-muted-foreground" />
      ) : (
        <ToggleRight size={22} aria-hidden="true" />
      )}
      {!compact && (skill.off ? "Off" : skill.discovery_hidden ? "Hidden" : "Visible")}
      {!compact && skill.mutation && " (Modified)"}
    </button>
  );
  return (
    <div>
      <ViewHeader
        title="Skills"
        meta={(skills ?? []).length}
        help="Reusable agent instructions stored in skill folders. Import existing skills or create your own."
        action={
          <div className="flex flex-wrap gap-2">
            <Popover open={importMenuOpen} onOpenChange={setImportMenuOpen}>
              <PopoverTrigger asChild>
                <Button
                  data-testid="skill-import-menu"
                  aria-label="Import or export skills"
                  size="sm"
                  variant="ghost"
                >
                  <Download size={14} />
                  <span className="hidden sm:inline">Import / export</span>
                  <ChevronDown size={12} className="hidden sm:block" />
                </Button>
              </PopoverTrigger>
              <PopoverContent
                aria-label="Import or export skills"
                align="end"
                className="w-56 space-y-1 p-1"
              >
                <Button
                  data-testid="import-skill-button"
                  size="sm"
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    setImportMenuOpen(false);
                    setImportingRepository(true);
                  }}
                >
                  <Download size={12} className="mr-1" /> Import from GitHub
                </Button>
                <Button
                  data-testid="import-local-skills-button"
                  size="sm"
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    setImportMenuOpen(false);
                    setImportingLocal(true);
                  }}
                >
                  <Download size={12} className="mr-1" /> Import from agents
                </Button>
                <Button
                  data-testid="export-skills-button"
                  size="sm"
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    setImportMenuOpen(false);
                    setExportingNative(true);
                  }}
                >
                  <Upload size={12} className="mr-1" /> Export to agents
                </Button>
                <a
                  className="block rounded-md px-3 py-2 text-xs text-muted-foreground hover:bg-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                  href="https://agentskills.io/specification"
                  target="_blank"
                  rel="noreferrer"
                >
                  Agent Skills specification
                </a>
              </PopoverContent>
            </Popover>
            <Button
              data-testid="new-skill-button"
              size="sm"
              onClick={() => setCreating(true)}
              className="font-label text-sm  "
            >
              <Plus size={12} className="mr-1" /> New skill
            </Button>
          </div>
        }
      />

      {(visibility.error || setVisibility.error) && (
        <p role="alert" className="text-destructive text-xs mb-2">
          {(visibility.error || setVisibility.error)?.message}
        </p>
      )}
      {library?.broken?.map((issue) => (
        <p key={issue.path} role="alert" className="text-destructive text-xs mb-2">
          {issue.path}: {issue.error}
        </p>
      ))}

      {/* Source filter pills */}
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <ResponsiveFilters
          activeCount={Number(sourceFilter !== "all") + Number(repositorySort !== "default")}
        >
          <div className="flex shrink-0 flex-wrap gap-1.5">
            {SOURCE_FILTERS.map((f) => (
              <button
                key={f.value}
                type="button"
                onClick={() => setSourceFilter(f.value)}
                data-testid={`skill-source-${f.value}`}
                aria-pressed={sourceFilter === f.value}
                className={`font-label text-sm  px-3 py-1.5 border transition-colors ${
                  sourceFilter === f.value
                    ? "bg-surface-highest text-on-surface border-transparent"
                    : "bg-transparent border-transparent text-muted-foreground hover:bg-surface-low hover:text-on-surface"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
          {!desktop && (
            <Button
              variant="ghost"
              size="sm"
              data-testid="skill-repository-sort"
              aria-label={`Sort by repository, ${repositorySort} order`}
              title="Cycle repository order: ascending, descending, then default"
              onClick={() =>
                setRepositorySort(
                  repositorySort === "default"
                    ? "asc"
                    : repositorySort === "asc"
                      ? "desc"
                      : "default",
                )
              }
            >
              <RepositorySortIcon size={14} />
              Repository order
            </Button>
          )}
        </ResponsiveFilters>

        {/* Search */}
        <div className="relative order-first min-w-40 flex-1 lg:max-w-md">
          <Search
            size={12}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            data-testid="skill-search-input"
            aria-label="Search skills"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && setQuery(e.currentTarget.value)}
            placeholder="Search skills..."
            className="pl-8 bg-background text-on-surface font-body text-sm placeholder:text-muted-foreground"
          />
        </div>
        {(!!skills?.length || multiselect) && (
          <div
            className={`flex flex-wrap items-center gap-1 ${multiselect ? "basis-full md:basis-auto" : ""}`}
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={multiselect ? "skills-select-displayed" : "skills-multiselect"}
              disabled={bulk.isPending || (multiselect && (!skills?.length || searchPending))}
              aria-pressed={multiselect ? selection.allSelected : undefined}
              onClick={() => {
                if (!multiselect) setMultiselect(true);
                else if (selection.allSelected) selection.clear();
                else selection.selectAll();
              }}
            >
              {multiselect
                ? selection.allSelected
                  ? "Deselect displayed"
                  : "Select displayed"
                : "Multiselect"}
            </Button>
            {multiselect && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="clear-selection"
                  disabled={bulk.isPending || !selection.selectedIds.length}
                  onClick={selection.clear}
                >
                  Clear
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="skills-multiselect-exit"
                  disabled={bulk.isPending}
                  onClick={() => {
                    selection.clear();
                    setMultiselect(false);
                  }}
                >
                  Done
                </Button>
              </>
            )}
          </div>
        )}
      </div>

      {multiselect && selection.selectedIds.length > 0 && (
        <fieldset
          className="mb-3 flex flex-wrap items-center gap-2 border-y border-border py-1"
          data-testid="bulk-actions"
          aria-label="Selected skills and actions"
        >
          <span className="text-[13px]">{selection.selectedIds.length} selected</span>
          <fieldset className="flex min-w-0 flex-wrap items-center gap-1">
            <legend className="sr-only">Agent discovery</legend>
            <span aria-hidden="true" className="text-xs text-muted-foreground">
              Agent discovery
            </span>
            <HelpPopover label="Agent discovery">
              Hide excludes selected skills from agent discovery on this ORC installation. Hidden
              skills stay in Skills and can still be loaded by name or used in flows. Show restores
              discovery. This setting applies across projects.
            </HelpPopover>
            <Button
              data-testid="skills-bulk-hide"
              variant="outline"
              size="sm"
              disabled={bulk.isPending || !visibility.data}
              onClick={() => void runBulk("hide", selection.selectedIds)}
            >
              Hide
            </Button>
            <Button
              data-testid="skills-bulk-show"
              variant="outline"
              size="sm"
              disabled={bulk.isPending || !visibility.data}
              onClick={() => void runBulk("show", selection.selectedIds)}
            >
              Show
            </Button>
          </fieldset>
          <Button
            data-testid="skills-bulk-sync"
            variant="outline"
            size="sm"
            title="Local edits are kept; conflicts need review"
            disabled={
              bulk.isPending ||
              !selectedImported.length ||
              origins.some((origin) => origin.isPending)
            }
            onClick={() =>
              void runBulk(
                "sync",
                selectedImported.map((skill) => skill.name),
              )
            }
          >
            {bulk.isPending && bulk.variables?.action === "sync"
              ? "Syncing…"
              : `Sync from GitHub${selectedImported.length ? ` (${selectedImported.length})` : ""}`}
          </Button>
          <Button
            data-testid="skills-bulk-delete"
            variant="outline"
            size="sm"
            className="text-destructive"
            title="Built-in skills cannot be deleted"
            disabled={bulk.isPending || !selectedUser.length}
            onClick={() => setConfirmingDelete(true)}
          >
            {`Delete${selectedUser.length ? ` (${selectedUser.length})` : ""}`}
          </Button>
        </fieldset>
      )}
      <ConfirmDialog
        open={confirmingDelete}
        title="Delete skills"
        description={`Delete ${selectedUser.map((skill) => skill.name).join(", ")}? This removes the skill folders and cannot be undone.`}
        isPending={bulk.isPending}
        onCancel={() => setConfirmingDelete(false)}
        onConfirm={() => {
          setConfirmingDelete(false);
          void runBulk(
            "delete",
            selectedUser.map((skill) => skill.name),
          );
        }}
      />
      {origins.some((origin) => origin.error) && (
        <p role="alert" className="text-sm text-destructive">
          Could not check GitHub origins: {origins.find((origin) => origin.error)?.error?.message}
        </p>
      )}
      {bulkResult && (
        <div data-testid="skills-bulk-result" role="status" className="mb-3 text-sm">
          <p>
            {bulkResult.succeeded.length} {BULK_DONE[bulkResult.action]}
            {bulkResult.failed.length ? `; ${bulkResult.failed.length} need attention.` : "."}
          </p>
          {bulkResult.failed.map((item) => (
            <button
              key={item.id}
              type="button"
              className="block text-left text-destructive underline"
              onClick={() => openSkillDetail(item.id)}
            >
              {item.id}: {item.error}
            </button>
          ))}
        </div>
      )}
      {isLoading ? (
        <div className="space-y-2">
          {[...Array(5)].map((_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton placeholders
            <Skeleton key={i} className="h-10 w-full bg-surface-highest" />
          ))}
        </div>
      ) : (skills ?? []).length === 0 ? (
        <EmptyState message={query ? "No skills match your search" : "No skills found"} />
      ) : !desktop ? (
        <div className="divide-y divide-outline-variant">
          {displayedSkills.map((skill) => (
            <div
              key={skill.name}
              data-testid="skill-row"
              data-skill-name={skill.name}
              className="flex min-w-0 items-center gap-1 py-2"
            >
              {multiselect && (
                <label className="flex size-11 shrink-0 items-center justify-center">
                  <input
                    type="checkbox"
                    data-testid="skill-select"
                    aria-label={`Select ${skill.name}`}
                    checked={selection.selectedIds.includes(skill.name)}
                    disabled={bulk.isPending || searchPending}
                    onChange={() => selection.toggle(skill.name)}
                    className="size-4 accent-primary"
                  />
                </label>
              )}
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  data-testid="skill-open"
                  className="block min-h-11 w-full min-w-0 text-left text-sm"
                  title={skill.name}
                  onClick={() => openSkillDetail(skill.name)}
                >
                  <span className="block truncate font-medium">{skill.name}</span>
                  {skill.description && (
                    <span className="block truncate text-muted-foreground">
                      {skill.description}
                    </span>
                  )}
                </button>
                <div className="flex min-w-0 items-center gap-x-2 text-xs text-muted-foreground">
                  <span data-testid="skill-source-cell" className="shrink-0">
                    {skill.source}
                  </span>
                  <span
                    data-testid="skill-scope-cell"
                    title={skillScope(skill)}
                    className="min-w-0 truncate"
                  >
                    <span className="sr-only">Scope: </span>
                    {skillScope(skill)}
                  </span>
                  {skill.mutation && <span className="shrink-0 text-primary">Modified</span>}
                  <span data-testid="skill-repository-cell" className="min-w-0 flex-1 truncate">
                    {repositoryByName.get(skill.name) ? (
                      <a
                        data-testid="skill-repository-link"
                        href={`https://github.com/${repositoryByName.get(skill.name)}`}
                        target="_blank"
                        rel="noreferrer"
                        className="hover:underline"
                        title={repositoryByName.get(skill.name)}
                      >
                        {repositoryByName.get(skill.name)}
                      </a>
                    ) : null}
                  </span>
                </div>
              </div>
              {discoveryControl(skill, true)}
            </div>
          ))}
        </div>
      ) : (
        <div className="overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow className="border-b border-outline-variant hover:bg-transparent">
                {multiselect && (
                  <TableHead className="w-12">
                    <span className="sr-only">Select skills</span>
                  </TableHead>
                )}
                <TableHead className="font-label text-sm  text-muted-foreground">Name</TableHead>
                <TableHead className="font-label text-sm  text-muted-foreground">
                  Description
                </TableHead>
                <TableHead className="font-label text-sm  text-muted-foreground w-24">
                  Source
                </TableHead>
                <TableHead className="text-sm text-muted-foreground">Scope</TableHead>
                <TableHead
                  data-testid="skill-repository-header"
                  aria-sort={REPOSITORY_SORT_ORDER[repositorySort]}
                >
                  <button
                    type="button"
                    data-testid="skill-repository-sort"
                    className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground hover:text-on-surface"
                    onClick={() => {
                      if (repositorySort === "default") setRepositorySort("asc");
                      else if (repositorySort === "asc") setRepositorySort("desc");
                      else setRepositorySort("default");
                    }}
                    title="Sort by GitHub repository: ascending, descending, then default order"
                  >
                    GitHub repository <RepositorySortIcon size={14} aria-hidden="true" />
                  </button>
                </TableHead>
                <TableHead className="text-xs text-muted-foreground">Agent discovery</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {displayedSkills.map((skill) => (
                <TableRow
                  key={skill.name}
                  data-testid="skill-row"
                  data-skill-name={skill.name}
                  className="border-b border-outline-variant/50 hover:bg-surface-low cursor-pointer"
                  onClick={() => openSkillDetail(skill.name)}
                >
                  {multiselect && (
                    <TableCell onClick={(event) => event.stopPropagation()}>
                      <label className="flex size-11 items-center justify-center">
                        <input
                          type="checkbox"
                          data-testid="skill-select"
                          aria-label={`Select ${skill.name}`}
                          checked={selection.selectedIds.includes(skill.name)}
                          disabled={bulk.isPending || searchPending}
                          onChange={() => selection.toggle(skill.name)}
                          className="size-4 accent-primary"
                        />
                      </label>
                    </TableCell>
                  )}
                  <TableCell className="font-body text-sm font-medium text-on-surface">
                    <button
                      type="button"
                      data-testid="skill-open"
                      className="min-h-11 text-left hover:text-primary"
                      onClick={(event) => {
                        event.stopPropagation();
                        openSkillDetail(skill.name);
                      }}
                    >
                      {skill.name}
                    </button>
                    {skill.mutation && (
                      <span className="ml-2 text-primary text-xs" title="Instructions were edited">
                        Modified
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="font-body text-sm text-muted-foreground max-w-md truncate">
                    {skill.description || "\u2014"}
                  </TableCell>
                  <TableCell data-testid="skill-source-cell">
                    <span
                      className={`inline-flex py-0.5 font-label text-sm ${SOURCE_COLORS[skill.source]}`}
                    >
                      {skill.source}
                    </span>
                  </TableCell>
                  <TableCell
                    data-testid="skill-scope-cell"
                    title={skillScope(skill)}
                    className="max-w-48 truncate text-sm text-muted-foreground"
                  >
                    {skillScope(skill)}
                  </TableCell>
                  <TableCell
                    data-testid="skill-repository-cell"
                    onClick={(event) => event.stopPropagation()}
                    className="max-w-56 truncate text-sm text-muted-foreground"
                  >
                    {repositoryByName.get(skill.name) ? (
                      <a
                        data-testid="skill-repository-link"
                        href={`https://github.com/${repositoryByName.get(skill.name)}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-primary hover:underline"
                        title={repositoryByName.get(skill.name)}
                      >
                        {repositoryByName.get(skill.name)}
                      </a>
                    ) : (
                      "-"
                    )}
                  </TableCell>
                  <TableCell onClick={(event) => event.stopPropagation()}>
                    {discoveryControl(skill)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {library && library.total > 30 && (
        <div className="flex items-center justify-end gap-3 mt-4" data-testid="skills-pagination">
          <span className="text-sm text-muted-foreground" data-testid="skills-page-summary">
            {offset + 1}–{Math.min(offset + library.skills.length, library.total)} of{" "}
            {library.total}
          </span>
          <Button
            variant="outline"
            size="sm"
            data-testid="skills-previous"
            disabled={offset === 0 || isLoading}
            onClick={() => setPage({ scope: pageScope, offset: Math.max(0, offset - 30) })}
          >
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="skills-next"
            disabled={library.next_offset === null || isLoading}
            onClick={() => setPage({ scope: pageScope, offset: library.next_offset ?? offset })}
          >
            Next
          </Button>
        </div>
      )}

      <SkillDetailSheet
        key={selectedSkill}
        scope={scope}
        allProjects={project === "all"}
        projects={projects ?? []}
        skillName={selectedSkill}
        open={Boolean(selectedSkill)}
        onClose={closeSkillDetail}
      />

      {creating && <CreateSkillDialog open={creating} onClose={() => setCreating(false)} />}
      {importingRepository && <ImportSkillDialog onClose={() => setImportingRepository(false)} />}
      {importingLocal && <ImportLocalSkillsDialog onClose={() => setImportingLocal(false)} />}
      {exportingNative && <ExportSkillsDialog onClose={() => setExportingNative(false)} />}
    </div>
  );
}

function SkillDetailSheet({
  skillName,
  scope,
  allProjects,
  projects,
  open,
  onClose,
}: {
  skillName: string | null;
  scope: ScopeQuery;
  allProjects: boolean;
  projects: { id: string; name: string }[];
  open: boolean;
  onClose: () => void;
}) {
  const [instructionProject, setInstructionProject] = useViewParam<string>("skillProject", "");
  const contextId = useId();
  const assignments = useQuery({
    queryKey: ["skill-projects", skillName],
    queryFn: () => api.skills.projects(skillName as string),
    enabled: open && Boolean(skillName),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnMount: "always",
    retry: false,
  });
  const assignedProjects = [...new Set(assignments.data?.project_ids ?? [])].sort();
  const queryClient = useQueryClient();
  const [scopeError, setScopeError] = useState("");
  const saveScope = useMutation({
    mutationFn: (projectIds: string[]) => api.skills.setProjects(skillName as string, projectIds),
    onMutate: () => setScopeError(""),
    onSuccess: (result) => {
      queryClient.setQueryData(["skill-projects", skillName], result);
      void queryClient.invalidateQueries({ queryKey: ["skills"] });
    },
    onError: (cause) => setScopeError(cause instanceof Error ? cause.message : String(cause)),
  });
  const selectedProject = assignedProjects.includes(instructionProject)
    ? instructionProject
    : assignedProjects[0];
  const detailScope: ScopeQuery = allProjects
    ? selectedProject
      ? { project_id: selectedProject }
      : { scope: "global" }
    : scope;
  const scopeReady = !allProjects || (assignments.isSuccess && !assignments.isFetching);
  const readableName = scopeReady ? skillName : null;
  const { data, isLoading, error, refetch } = useSkill(readableName, undefined, detailScope);
  const skill = data as SkillFull | undefined;
  const [selectedFile, setSelectedFile] = useViewParam<string>("skillFile", "SKILL.md");
  const fileQuery = useSkill(readableName, selectedFile ?? "SKILL.md", detailScope);
  const file = fileQuery.data as SkillRefContent | undefined;
  const [expanded, setExpanded] = useState(false);
  const documentId = `skill:${detailScope.project_id ?? "global"}:${skillName}:${selectedFile ?? "SKILL.md"}`;
  const projectName = (id?: string) =>
    id ? (projects.find((item) => item.id === id)?.name ?? id) : "Global";
  const detailError = (allProjects && assignments.error) || error;
  function selectFile(path?: string): boolean {
    if ((path ?? "SKILL.md") === (selectedFile ?? "SKILL.md")) return true;
    if (!confirmDocumentClose(documentId)) return false;
    setSelectedFile(path ?? "SKILL.md");
    return true;
  }
  const navigation = skill ? (
    <DocumentTabs
      files={["SKILL.md", ...(skill.files ?? []).map((entry) => entry.name)]}
      selected={selectedFile ?? "SKILL.md"}
      onSelect={(path) => selectFile(path === "SKILL.md" ? undefined : path)}
      testId="skill-file"
      entryTestId="skill-show-entry"
    />
  ) : null;

  return (
    <Sheet open={open} onOpenChange={(v) => !v && confirmDocumentClose(documentId) && onClose()}>
      <SheetContent defaultWidth={1120} resizeKey="skills">
        <SheetHeader>
          <SheetTitle>{skill?.name ?? "Skill Details"}</SheetTitle>
          {skill?.description && (
            <p className="font-body text-sm text-muted-foreground mt-1">{skill.description}</p>
          )}
          {skill?.source === "user" && (
            <div className="mt-2">
              <SendToOrcButton item={{ kind: "skill", ref: skill.name, title: skill.name }} />
            </div>
          )}
          {scopeReady && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {assignments.isSuccess && (
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid="skill-scope"
                      disabled={saveScope.isPending}
                    >
                      Scope:{" "}
                      {assignedProjects.length === 0
                        ? "Global"
                        : assignedProjects.length === 1
                          ? projectName(assignedProjects[0])
                          : `${assignedProjects.length} projects`}
                      <ChevronDown size={12} />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent
                    aria-label="Skill scope"
                    align="start"
                    className="w-64 space-y-1 p-2"
                  >
                    <label className="flex min-h-9 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        data-testid="skill-scope-global"
                        checked={assignedProjects.length === 0}
                        disabled={assignedProjects.length === 0}
                        aria-disabled={saveScope.isPending}
                        onChange={() => !saveScope.isPending && saveScope.mutate([])}
                      />
                      Global (every project)
                    </label>
                    {projects.map((project) => (
                      <label key={project.id} className="flex min-h-9 items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          data-testid={`skill-scope-project-${project.id}`}
                          checked={assignedProjects.includes(project.id)}
                          aria-disabled={saveScope.isPending}
                          onChange={(event) =>
                            !saveScope.isPending &&
                            saveScope.mutate(
                              event.target.checked
                                ? [...assignedProjects, project.id]
                                : assignedProjects.filter((id) => id !== project.id),
                            )
                          }
                        />
                        {project.name}
                      </label>
                    ))}
                  </PopoverContent>
                </Popover>
              )}
              {scopeError && (
                <span role="alert" className="text-error">
                  {scopeError}
                </span>
              )}
              {allProjects && assignedProjects.length > 0 ? (
                <>
                  <Label htmlFor={contextId}>Instructions for</Label>
                  <select
                    id={contextId}
                    aria-label="Instructions for"
                    data-testid="skill-instruction-project"
                    className="form-control form-control-single w-auto max-w-full"
                    value={selectedProject}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (next === selectedProject || !assignedProjects.includes(next)) return;
                      if (confirmDocumentClose(documentId)) setInstructionProject(next);
                    }}
                  >
                    {assignedProjects.map((id) => (
                      <option key={id} value={id}>
                        {projectName(id)}
                      </option>
                    ))}
                  </select>
                </>
              ) : (
                <span data-testid="skill-instruction-context">
                  Instructions for {projectName(detailScope.project_id)}
                </span>
              )}
            </div>
          )}
        </SheetHeader>
        <SheetBody>
          {
            <>
              {scopeReady && skillName && skill && (
                <SkillHistoryPanel
                  key={detailScope.project_id ?? "global"}
                  name={skillName}
                  scope={detailScope}
                  mutation={skill.mutation}
                />
              )}
              {scopeReady && skillName && skill && <SkillSync name={skillName} />}
              {detailError ? (
                <ErrorState
                  message={(detailError as Error).message}
                  onRetry={() => void (assignments.error ? assignments.refetch() : refetch())}
                />
              ) : !scopeReady || isLoading || !skill ? (
                <div className="space-y-3">
                  {[...Array(4)].map((_, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton placeholders
                    <Skeleton key={i} className="h-8 w-full bg-surface-highest" />
                  ))}
                </div>
              ) : (
                <div className="space-y-6">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <DetailField label="Source">
                      <span
                        className={`inline-flex py-0.5 font-label text-sm ${SOURCE_COLORS[skill.source]}`}
                      >
                        {skill.source}
                      </span>
                    </DetailField>
                    <DetailField label="Path">
                      <code className="font-mono text-sm text-muted-foreground break-all">
                        {skill.path}
                      </code>
                    </DetailField>
                  </div>

                  <div>
                    <div className="font-label text-sm  text-muted-foreground mb-2">
                      {selectedFile ?? "SKILL.md"}
                    </div>
                    <div className="overflow-hidden">
                      {file?.encoding === "base64" && <div className="p-3">{navigation}</div>}
                      {fileQuery.error ? (
                        <p role="alert">{(fileQuery.error as Error).message}</p>
                      ) : fileQuery.isLoading ? (
                        <p>Loading...</p>
                      ) : file?.encoding === "base64" ? (
                        <CodeEditor
                          path={selectedFile ?? "SKILL.md"}
                          value={file?.content ?? ""}
                          readOnly
                          hidePreview
                          height={400}
                          testId="skill-file-content"
                        />
                      ) : (
                        <DocumentWorkspace
                          compact
                          key={documentId}
                          documentId={documentId}
                          expanded={expanded}
                          onExpandedChange={setExpanded}
                          navigation={navigation}
                          path={selectedFile ?? "SKILL.md"}
                          content={file?.content ?? ""}
                          testId="skill-file-content"
                          onSave={
                            skill.source === "user" && file?.encoding === "utf8"
                              ? async (content, expectedContent) => {
                                  const path = selectedFile ?? "SKILL.md";
                                  if (skill.mutation && path === "SKILL.md") {
                                    await api.skills.updateInstructions(skill.name, {
                                      project_id: detailScope.project_id ?? null,
                                      content,
                                      expected_content: expectedContent,
                                      reason: "Manual instruction edit",
                                      author: "human",
                                    });
                                  } else
                                    await api.skills.editFile(skill.name, {
                                      path,
                                      content,
                                      expectedContent,
                                    });
                                  await queryClient.invalidateQueries({
                                    queryKey: ["skill", skill.name],
                                  });
                                  await queryClient.invalidateQueries({ queryKey: ["skills"] });
                                  await queryClient.invalidateQueries({
                                    queryKey: ["skill-history", skill.name],
                                  });
                                  return content;
                                }
                              : undefined
                          }
                        />
                      )}
                      {file?.encoding === "base64" && (
                        <p className="p-4 text-xs text-muted-foreground">
                          Binary asset shown as base64 (read-only).
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </>
          }
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

function CreateSkillDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const createSkill = useCreateSkill();
  const [files, setFiles] = useState<
    Array<{
      id: string;
      path: string;
      content: string;
      encoding: "utf8" | "base64";
    }>
  >([]);
  const [importError, setImportError] = useState<string>();
  const [importing, setImporting] = useState(false);
  const dirty = Boolean(name || content || files.length);
  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent): void {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function close(): void {
    if (createSkill.isPending || importing) return;
    if (!dirty || window.confirm("Discard this unsaved skill?")) onClose();
  }

  async function importFolder(uploaded: FileList | null): Promise<void> {
    if (!uploaded?.length) return;
    setImporting(true);
    setImportError(undefined);
    try {
      const imported = (await readPrimitiveFolder(uploaded)).map((file) => ({
        ...file,
        encoding: file.encoding ?? "utf8",
        id: crypto.randomUUID(),
      }));
      const entry = imported.find((file) => file.path === "SKILL.md");
      if (!entry) throw new Error("Choose a skill folder containing SKILL.md");
      if (entry.encoding !== "utf8") throw new Error("SKILL.md must be UTF-8 text");
      setContent(entry.content);
      setName(uploaded[0].webkitRelativePath.split("/")[0]);
      setFiles(imported.filter((file) => file !== entry));
    } catch (error) {
      setImportError((error as Error).message);
    } finally {
      setImporting(false);
    }
  }

  const handleSubmit = () => {
    if (
      !name.trim() ||
      !content.trim() ||
      createSkill.isPending ||
      importing ||
      files.some((file) => !file.path.trim())
    )
      return;
    createSkill.mutate(
      {
        name: name.trim(),
        content: content.trim(),
        files: files.map(({ path, content, encoding }) => ({
          path,
          content,
          encoding,
        })),
      },
      { onSuccess: onClose },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && close()}>
      <DialogContent className="bg-surface border-outline-variant w-[calc(100%-1rem)] max-w-5xl max-h-[94dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="font-headline text-base  text-on-surface">New skill</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            handleSubmit();
          }}
          className="space-y-3 mt-2"
        >
          <Label htmlFor="skill-folder-input">Import skill folder</Label>
          <Input
            id="skill-folder-input"
            data-testid="skill-folder-input"
            type="file"
            multiple
            {...{ webkitdirectory: "" }}
            onChange={(event) => void importFolder(event.target.files)}
          />
          <div className="space-y-1.5">
            <Label className="font-label text-sm  text-muted-foreground">Name *</Label>
            <Input
              aria-label="Name"
              data-testid="skill-name-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="my-skill"
              className="bg-background text-on-surface font-body text-sm"
              autoFocus
            />
          </div>
          <div className="space-y-1.5">
            <Label className="font-label text-sm  text-muted-foreground">SKILL.md *</Label>
            <MarkdownEditor
              compact
              testId="skill-content-input"
              path="SKILL.md"
              value={content}
              onChange={setContent}
              onSave={handleSubmit}
            />
          </div>
          <div className="space-y-3">
            <Button
              data-testid="skill-add-file"
              type="button"
              variant="outline"
              onClick={() =>
                setFiles([
                  ...files,
                  {
                    id: crypto.randomUUID(),
                    path: "",
                    content: "",
                    encoding: "utf8",
                  },
                ])
              }
            >
              Add file
            </Button>
            {files.map((file) => (
              <div
                key={file.id}
                data-testid="skill-supporting-file"
                className="space-y-2 border border-outline-variant p-3"
              >
                <Input
                  data-testid="skill-file-path-input"
                  aria-label="File path"
                  placeholder="references/guide.md or scripts/check.py"
                  value={file.path}
                  onChange={(event) =>
                    setFiles(
                      files.map((item) =>
                        item.id === file.id ? { ...item, path: event.target.value } : item,
                      ),
                    )
                  }
                />
                <CodeEditor
                  compact
                  testId="skill-file-content-input"
                  path={file.path || "supporting.txt"}
                  readOnly={file.encoding === "base64"}
                  label={`Content of ${file.path || "supporting file"}`}
                  value={file.content}
                  height={180}
                  onChange={(value) =>
                    setFiles(
                      files.map((item) =>
                        item.id === file.id ? { ...item, content: value } : item,
                      ),
                    )
                  }
                />
                {file.encoding === "base64" && (
                  <p className="text-xs text-muted-foreground">Binary asset (base64)</p>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setFiles(files.filter((item) => item.id !== file.id))}
                >
                  Remove file
                </Button>
              </div>
            ))}
          </div>
          {(importError || createSkill.error) && (
            <p role="alert" className="text-sm text-destructive">
              {importError ?? createSkill.error?.message}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={close}
              className="font-label text-sm text-muted-foreground"
            >
              Cancel
            </Button>
            <Button
              data-testid="skill-submit"
              type="submit"
              size="sm"
              disabled={
                importing ||
                createSkill.isPending ||
                !name.trim() ||
                !content.trim() ||
                files.some((file) => !file.path.trim())
              }
              className="font-label text-sm "
            >
              {createSkill.isPending ? "Creating..." : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
