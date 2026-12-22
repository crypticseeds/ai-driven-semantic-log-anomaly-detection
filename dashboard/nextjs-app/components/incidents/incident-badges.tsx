import { Badge } from "@/components/ui/badge";
import { IncidentSeverity, IncidentStatus } from "@/lib/api";
import { cn } from "@/lib/utils";

const SEVERITY_CLASS: Record<IncidentSeverity, string> = {
    CRITICAL: "border-red-500/40 bg-red-500/15 text-red-600",
    HIGH: "border-orange-500/40 bg-orange-500/15 text-orange-600",
    MEDIUM: "border-amber-500/40 bg-amber-500/15 text-amber-600",
    LOW: "border-emerald-500/40 bg-emerald-500/15 text-emerald-600",
};

const STATUS_CLASS: Record<IncidentStatus, string> = {
    detected: "border-transparent bg-destructive text-destructive-foreground",
    validated: "border-transparent bg-secondary text-secondary-foreground",
    acknowledged: "",
    investigating: "border-transparent bg-sky-500/15 text-sky-600",
    resolved: "border-transparent bg-emerald-500/15 text-emerald-600",
};

export function SeverityBadge({ severity }: { severity: IncidentSeverity }) {
    return (
        <Badge variant="outline" className={SEVERITY_CLASS[severity]}>
            {severity}
        </Badge>
    );
}

export function StatusBadge({ status }: { status: IncidentStatus }) {
    return (
        <Badge
            variant="outline"
            className={cn("capitalize", STATUS_CLASS[status])}
            data-status={status}
        >
            {status}
        </Badge>
    );
}
