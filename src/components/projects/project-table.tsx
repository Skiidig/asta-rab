import Link from "next/link";
import { ArrowUpRight, FolderKanban } from "lucide-react";

import { EmptyState } from "@/components/shared/empty-state";
import { ProjectStatusBadge } from "@/components/shared/status-badge";
import { ButtonLink } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDate, formatIDRMoney } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { Project } from "@/types";

/**
 * Tabular project list for desktop. On small screens the table scrolls
 * horizontally; the Projects page uses `ProjectCard` for the card layout.
 */
export function ProjectTable({
  projects,
  className,
  emptyState,
  compact = false,
}: {
  projects: Project[];
  className?: string;
  emptyState?: React.ReactNode;
  /**
   * Mode ringkas untuk dashboard: daftar baris fleksibel (bukan tabel lebar)
   * agar Total RAB dan Status selalu terbaca penuh di panel sempit tanpa
   * scroll horizontal pada layar 1280 px.
   */
  compact?: boolean;
}) {
  if (projects.length === 0) {
    return (
      <div className={className}>
        {emptyState ?? (
          <EmptyState
            icon={FolderKanban}
            title="Belum ada proyek"
            description="Proyek yang Anda buat akan muncul di sini."
          />
        )}
      </div>
    );
  }

  if (compact) {
    return (
      <ul className={cn("divide-y divide-border", className)}>
        {projects.map((project) => (
          <li key={project.id}>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
              <div className="min-w-0 flex-1 basis-[200px]">
                <Link
                  href={`/projects/${project.id}`}
                  title={project.name}
                  className="inline-flex min-h-11 items-center font-medium break-words text-foreground hover:text-primary"
                >
                  {project.name}
                </Link>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  <span className="block break-words">{project.client || "—"}</span>
                  <span className="block whitespace-nowrap tabular-nums">
                    {project.documentCount} dokumen RAB
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2.5">
                <span className="text-right text-[13px] font-medium whitespace-nowrap tabular-nums text-foreground">
                  {formatIDRMoney(project.totalRab)}
                </span>
                <ProjectStatusBadge status={project.status} />
                <ButtonLink
                  href={`/projects/${project.id}`}
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Lihat detail proyek ${project.name}`}
                >
                  <ArrowUpRight className="size-4" />
                </ButtonLink>
              </div>
            </div>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div
      className={cn(
        "min-w-0 overflow-hidden rounded-xl border border-border bg-surface shadow-card",
        className,
      )}
    >
      <Table className="min-w-[760px]">
        <TableHeader className="bg-background/60">
          <TableRow className="hover:bg-transparent">
            <TableHead>Proyek</TableHead>
            <TableHead>Klien</TableHead>
            <TableHead>Lokasi</TableHead>
            <TableHead>Mulai</TableHead>
            <TableHead className="text-right">Total RAB</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="w-12">
              <span className="sr-only">Aksi</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {projects.map((project) => (
            <TableRow key={project.id}>
              <TableCell className="min-w-[180px] max-w-[320px] whitespace-normal">
                <Link
                  href={`/projects/${project.id}`}
                  title={project.name}
                  className="group inline-flex min-h-11 items-center font-medium break-words text-foreground hover:text-primary"
                >
                  {project.name}
                </Link>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {project.documentCount} dokumen RAB
                </span>
              </TableCell>
              <TableCell
                className="max-w-[200px] whitespace-normal break-words text-muted-foreground"
                title={project.client || undefined}
              >
                {project.client || "—"}
              </TableCell>
              <TableCell
                className="max-w-[200px] whitespace-normal break-words text-muted-foreground"
                title={project.location || undefined}
              >
                {project.location || "—"}
              </TableCell>
              <TableCell className="whitespace-nowrap text-muted-foreground">
                {project.startDate ? formatDate(project.startDate) : "—"}
              </TableCell>
              <TableCell className="text-right font-medium whitespace-nowrap tabular-nums">
                {formatIDRMoney(project.totalRab)}
              </TableCell>
              <TableCell>
                <ProjectStatusBadge status={project.status} />
              </TableCell>
              <TableCell className="pr-3">
                <ButtonLink
                  href={`/projects/${project.id}`}
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Lihat detail proyek ${project.name}`}
                >
                  <ArrowUpRight className="size-4" />
                </ButtonLink>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
