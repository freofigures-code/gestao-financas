"use client";

import { AlertTriangle, PackageCheck, Printer, SearchCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { hoursLabel, when, type Job, type PlanResponse } from "@/components/stock/types";

function JobRow({ job }: { job: Job }) {
  return (
    <li className={cn("rounded-xl border p-3", job.late && "border-rose-500/50 bg-rose-500/5")}>
      <div className="text-sm font-semibold leading-snug">{job.piece}</div>
      <div className="mt-1 text-xs text-muted-foreground">
        {when(job.start)} até {when(job.end)} · {hoursLabel(job.hours)}{job.hoursMissing ? " (tempo não cadastrado)" : ""}
      </div>
      <div className="mt-1 text-xs">
        {job.reason === "order"
          ? <span className={job.late ? "font-semibold text-rose-600" : "text-foreground"}>{job.late ? "Vai atrasar · " : ""}Pedido {job.orderSn} · enviar até {when(job.shipBy)}</span>
          : <span className="text-muted-foreground">Reposição da prateleira</span>}
      </div>
    </li>
  );
}

export function Production({ plan }: { plan: PlanResponse }) {
  const late = new Set(plan.jobs.filter((job) => job.late).map((job) => job.orderSn));
  const blocked = plan.jobs.filter((job) => job.problem);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        {[
          ["Prontos para enviar", plan.ready.length, "text-emerald-600"],
          ["Peças a imprimir", plan.jobs.filter((job) => job.reason === "order").length, ""],
          ["Vão atrasar", late.size, late.size ? "text-rose-600" : ""],
        ].map(([label, value, tone]) => (
          <div key={String(label)} className="rounded-2xl border bg-card p-3 sm:p-4">
            <div className={cn("text-2xl font-bold", String(tone))}>{value}</div>
            <div className="text-xs leading-tight text-muted-foreground">{label}</div>
          </div>
        ))}
      </div>

      {plan.toCheck.length ? (
        <section className="rounded-2xl border border-amber-500/40 bg-amber-500/5 p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><SearchCheck size={16} /> Confira se já tem pronta</h2>
          <p className="mt-1 text-xs text-muted-foreground">Estas peças nunca foram contadas, então entraram na fila como se não houvesse nenhuma.</p>
          <ul className="mt-2 space-y-1 text-sm">
            {plan.toCheck.slice(0, 8).map((item) => <li key={`${item.orderSn}${item.piece}`}>{item.quantity}x {item.piece} <span className="text-xs text-muted-foreground">· até {when(item.shipBy)}</span></li>)}
          </ul>
          {plan.toCheck.length > 8 ? <p className="mt-1 text-xs text-muted-foreground">E mais {plan.toCheck.length - 8}.</p> : null}
        </section>
      ) : null}

      {blocked.length ? (
        <section className="rounded-2xl border border-rose-500/40 bg-rose-500/5 p-4 text-sm">
          <h2 className="flex items-center gap-2 font-semibold"><AlertTriangle size={16} /> Não cabem nas impressoras cadastradas</h2>
          <ul className="mt-2 space-y-1">{blocked.map((job, index) => <li key={index}>{job.piece}{job.orderSn ? ` · pedido ${job.orderSn}` : ""}</li>)}</ul>
        </section>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        {plan.settings.printers.map((printer) => {
          const jobs = plan.jobs.filter((job) => job.printer === printer.name);
          return (
            <section key={printer.name} className="rounded-2xl border bg-card p-4">
              <h2 className="flex items-center gap-2 font-semibold"><Printer size={17} className="text-indigo-600" /> {printer.name}</h2>
              {jobs.length === 0 ? <p className="mt-3 text-sm text-muted-foreground">Nada na fila.</p> : (
                <ol className="mt-3 space-y-2">{jobs.slice(0, 8).map((job, index) => <JobRow key={index} job={job} />)}</ol>
              )}
              {jobs.length > 8 ? <p className="mt-2 text-xs text-muted-foreground">E mais {jobs.length - 8} na sequência.</p> : null}
            </section>
          );
        })}
      </div>

      {plan.ready.length ? (
        <section className="rounded-2xl border bg-card p-4">
          <h2 className="flex items-center gap-2 font-semibold"><PackageCheck size={17} className="text-emerald-600" /> Prontos para embalar e enviar</h2>
          <ul className="mt-3 divide-y text-sm">
            {plan.ready.map((order) => (
              <li key={order.orderSn} className="py-2">
                <div>{order.items.join(" + ")}</div>
                <div className="text-xs text-muted-foreground">Pedido {order.orderSn} · enviar até {when(order.shipBy)}</div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
