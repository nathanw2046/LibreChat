import React, { memo, useMemo } from 'react';
import { ChevronDown, ExternalLink, Network, ShieldAlert, TableProperties } from 'lucide-react';
import { EmployeePortal, employeeCitationHref } from './employeeCitations';
import { useLocalize } from '~/hooks';

type ReviewState = 'approved' | 'unreviewed';
type Polarity = 'positive' | 'negative';

interface CardHop {
  source: string;
  source_type?: string;
  predicate: string;
  target: string;
  target_type?: string;
  polarity?: Polarity;
  conditions?: string[];
  exceptions?: string[];
  page: number;
  review: ReviewState;
  citation_url: string;
  doc_title?: string;
}

interface CardAttribute {
  key: string;
  value: string;
  unit?: string;
  polarity?: Polarity;
  conditions?: string[];
  exceptions?: string[];
  page: number;
  review: ReviewState;
  citation_url: string;
  doc_title?: string;
}

interface PathCard {
  kind: 'path';
  review: ReviewState;
  hops: CardHop[];
}

interface AttrCard {
  kind: 'attributes';
  entity_name: string;
  entity_type?: string;
  review: ReviewState;
  attributes: CardAttribute[];
}

type GraphCardPayload = PathCard | AttrCard;

const SAFE_CITATION_URL =
  /^(?:https?:\/\/[^/\s]+)?\/api\/v1\/knowledge\/citations\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/[1-9]\d{0,8}$/;

function isSafeCitationUrl(url: unknown): url is string {
  return typeof url === 'string' && SAFE_CITATION_URL.test(url);
}

function parseGraphCard(raw: string): GraphCardPayload | null {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    if (parsed.review !== 'approved' && parsed.review !== 'unreviewed') {
      return null;
    }
    if (parsed.kind === 'path') {
      if (!Array.isArray(parsed.hops) || parsed.hops.length === 0 || parsed.hops.length > 3) {
        return null;
      }
      const valid = parsed.hops.every(
        (h: unknown): h is CardHop =>
          !!h &&
          typeof h === 'object' &&
          typeof (h as CardHop).source === 'string' &&
          typeof (h as CardHop).predicate === 'string' &&
          typeof (h as CardHop).target === 'string' &&
          typeof (h as CardHop).page === 'number' &&
          ((h as CardHop).review === 'approved' || (h as CardHop).review === 'unreviewed') &&
          isSafeCitationUrl((h as CardHop).citation_url),
      );
      return valid ? (parsed as PathCard) : null;
    }
    if (parsed.kind === 'attributes') {
      if (
        typeof parsed.entity_name !== 'string' ||
        !parsed.entity_name.trim() ||
        !Array.isArray(parsed.attributes) ||
        parsed.attributes.length === 0 ||
        parsed.attributes.length > 8
      ) {
        return null;
      }
      const valid = parsed.attributes.every(
        (a: unknown): a is CardAttribute =>
          !!a &&
          typeof a === 'object' &&
          typeof (a as CardAttribute).key === 'string' &&
          typeof (a as CardAttribute).value === 'string' &&
          typeof (a as CardAttribute).page === 'number' &&
          ((a as CardAttribute).review === 'approved' ||
            (a as CardAttribute).review === 'unreviewed') &&
          isSafeCitationUrl((a as CardAttribute).citation_url),
      );
      return valid ? (parsed as AttrCard) : null;
    }
    return null;
  } catch {
    return null;
  }
}

function ReviewPill({
  review,
  localize,
}: {
  review: ReviewState;
  localize: ReturnType<typeof useLocalize>;
}) {
  return review === 'approved' ? (
    <span className="bg-status-success-subtle text-status-success inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium">
      {localize('com_ui_graph_card_approved')}
    </span>
  ) : (
    <span className="bg-status-warning-subtle text-status-warning inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium">
      {localize('com_ui_graph_card_unreviewed')}
    </span>
  );
}

function QualifierPills({
  polarity,
  conditions,
  exceptions,
  localize,
}: {
  polarity?: Polarity;
  conditions?: string[];
  exceptions?: string[];
  localize: ReturnType<typeof useLocalize>;
}) {
  const hasAny =
    polarity === 'negative' ||
    (conditions && conditions.length > 0) ||
    (exceptions && exceptions.length > 0);
  if (!hasAny) {
    return null;
  }
  return (
    <div className="mt-1 flex flex-wrap gap-1.5 text-xs">
      {polarity === 'negative' && (
        <span className="bg-status-error-subtle text-status-error inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 font-semibold">
          <ShieldAlert className="h-3 w-3 shrink-0" />
          {localize('com_ui_graph_card_negative')}
        </span>
      )}
      {conditions?.map((cond, idx) => (
        <span
          key={`c-${idx}`}
          className="bg-status-info-subtle text-status-info rounded-sm px-1.5 py-0.5"
        >
          {localize('com_ui_graph_card_condition', { 0: cond })}
        </span>
      ))}
      {exceptions?.map((exc, idx) => (
        <span
          key={`e-${idx}`}
          className="bg-status-error-subtle text-status-error rounded-sm px-1.5 py-0.5"
        >
          {localize('com_ui_graph_card_exception', { 0: exc })}
        </span>
      ))}
    </div>
  );
}

const GraphEvidenceCard = memo(function GraphEvidenceCard({ raw }: { raw: string }) {
  const portal = React.useContext(EmployeePortal);
  const localize = useLocalize();
  const card = useMemo(() => parseGraphCard(raw), [raw]);
  if (!card) {
    return null;
  }

  const isPath = card.kind === 'path';
  const summaryTitle = isPath
    ? localize('com_ui_graph_card_path_title', { 0: String(card.hops.length) })
    : localize('com_ui_graph_card_attr_title', {
        0: card.entity_name,
        1: String(card.attributes.length),
      });

  return (
    <details className="group border-border-medium bg-surface-secondary/70 text-text-primary my-3 rounded-xl border text-sm shadow-sm">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 select-none">
        <span className="flex min-w-0 items-center gap-2">
          {isPath ? (
            <Network className="text-link h-4 w-4 shrink-0" />
          ) : (
            <TableProperties className="text-link h-4 w-4 shrink-0" />
          )}
          <span className="truncate font-medium">{summaryTitle}</span>
          <ReviewPill review={card.review} localize={localize} />
        </span>
        <ChevronDown className="text-text-secondary h-4 w-4 shrink-0 transition-transform group-open:rotate-180" />
      </summary>

      <div className="border-border-light border-t px-3.5 py-3">
        {isPath ? (
          <ol className="flex flex-col gap-2.5">
            {card.hops.map((hop, idx) => {
              const isNeg = hop.polarity === 'negative';
              const pageLabel = hop.doc_title
                ? localize('com_ui_graph_card_doc_page', {
                    0: hop.doc_title,
                    1: String(hop.page),
                  })
                : localize('com_ui_graph_card_page', { 0: String(hop.page) });
              return (
                <li
                  key={idx}
                  className={`rounded-lg border px-3 py-2 ${
                    isNeg
                      ? 'border-status-error-border bg-status-error-subtle/40'
                      : 'border-border-light bg-surface-primary/80'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs sm:text-sm">
                      <span className="bg-surface-tertiary rounded-sm px-1.5 py-0.5 font-medium">
                        {hop.source}
                      </span>
                      <span
                        className={
                          isNeg ? 'text-status-error font-semibold' : 'text-text-secondary'
                        }
                      >
                        {localize('com_ui_graph_card_predicate_arrow', { 0: hop.predicate })}
                      </span>
                      <span className="bg-surface-tertiary rounded-sm px-1.5 py-0.5 font-medium">
                        {hop.target}
                      </span>
                    </div>
                    <ReviewPill review={hop.review} localize={localize} />
                  </div>

                  <QualifierPills
                    polarity={hop.polarity}
                    conditions={hop.conditions}
                    exceptions={hop.exceptions}
                    localize={localize}
                  />

                  <div className="text-text-secondary mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="truncate">{pageLabel}</span>
                    <a
                      href={employeeCitationHref(hop.citation_url, portal)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-link hover:text-link-hover inline-flex items-center gap-1 font-medium hover:underline"
                    >
                      {localize('com_ui_graph_card_view_source')}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </li>
              );
            })}
          </ol>
        ) : (
          <div className="flex flex-col gap-2">
            {card.attributes.map((attr, idx) => {
              const pageLabel = attr.doc_title
                ? localize('com_ui_graph_card_doc_page', {
                    0: attr.doc_title,
                    1: String(attr.page),
                  })
                : localize('com_ui_graph_card_page', { 0: String(attr.page) });
              return (
                <div
                  key={idx}
                  className="border-border-light bg-surface-primary/80 rounded-lg border px-3 py-2"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-text-secondary text-xs">{attr.key}</span>
                    <div className="flex items-center gap-2">
                      <strong className="text-sm font-semibold">
                        {attr.unit ? `${attr.value} ${attr.unit}` : attr.value}
                      </strong>
                      <ReviewPill review={attr.review} localize={localize} />
                    </div>
                  </div>

                  <QualifierPills
                    polarity={attr.polarity}
                    conditions={attr.conditions}
                    exceptions={attr.exceptions}
                    localize={localize}
                  />

                  <div className="text-text-secondary mt-1 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="truncate">{pageLabel}</span>
                    <a
                      href={employeeCitationHref(attr.citation_url, portal)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-link hover:text-link-hover inline-flex items-center gap-1 font-medium hover:underline"
                    >
                      {localize('com_ui_graph_card_view_source')}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </details>
  );
});

GraphEvidenceCard.displayName = 'GraphEvidenceCard';
export default GraphEvidenceCard;
