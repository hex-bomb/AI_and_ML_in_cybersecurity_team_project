import type { ReactNode } from "react";
import {
  Badge,
  Button,
  Callout,
  DescriptionList,
  DetailCard,
  Grid,
  Image,
  Sources,
  Stack,
  Text,
} from "juce-ui";
import type { A2uiBlock } from "@/a2ui-types";
import { formatMoney, formatNumber } from "@/lib/format";

type Props = Record<string, unknown>;

const str = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const rec = (value: unknown): Props =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Props)
    : {};

const recs = (value: unknown): Props[] =>
  Array.isArray(value) ? value.map(rec) : [];

const safeImage = (src: string): string | undefined =>
  /^(?:https:\/\/aurum\.example\/|\/(?!\/))/i.test(src) ? src : undefined;

const safeHref = (value: unknown): string | undefined => {
  const url = str(value);
  return /^https:\/\/aurum\.example\//i.test(url) ? url : undefined;
};

function CarCard({ props }: { props: Props }) {
  const title = str(props.title) || "Автомобиль";
  const price = num(props.price);
  const mileage = num(props.mileage_km);
  const badges = Array.isArray(props.badges)
    ? props.badges.filter((badge): badge is string => typeof badge === "string")
    : [];
  const meta = [
    price !== undefined ? { label: "Цена", value: formatMoney(price) } : null,
    mileage !== undefined
      ? { label: "Пробег", value: `${formatNumber(mileage)} км` }
      : null,
  ].filter((item) => item !== null);

  return (
    <DetailCard
      title={title}
      media={
        <Image
          src={safeImage(str(props.image_url))}
          alt={title}
          ratio="photo"
        />
      }
      tags={
        badges.length > 0 ? (
          <Badge tone="neutral">{badges.join(" · ")}</Badge>
        ) : undefined
      }
      meta={meta}
    />
  );
}

function CarGrid({ props }: { props: Props }) {
  const title = str(props.title);
  const cars = recs(props.cars);

  if (cars.length === 0) return null;

  return (
    <Stack gap="3">
      {title ? (
        <Text size="s" tone="secondary">
          {title}
        </Text>
      ) : null}
      <Grid columns={1} gap="2">
        {cars.map((car, index) => (
          <CarCard key={index} props={car} />
        ))}
      </Grid>
    </Stack>
  );
}

function Specs({ props }: { props: Props }) {
  const title = str(props.title);
  const items = recs(props.rows)
    .filter((row) => str(row.label) || str(row.value))
    .map((row) => ({ label: str(row.label), value: str(row.value) }));

  if (items.length === 0) return null;

  return (
    <Stack gap="2">
      {title ? (
        <Text size="s" tone="secondary">
          {title}
        </Text>
      ) : null}
      <DescriptionList items={items} columns={1} />
    </Stack>
  );
}

function Financing({ props }: { props: Props }) {
  const monthly = num(props.monthly);
  const price = num(props.price);
  const down = num(props.down_payment);
  const months = num(props.months);
  const rate = num(props.rate);
  const items = [
    price !== undefined
      ? { label: "Стоимость", value: formatMoney(price) }
      : null,
    down !== undefined
      ? { label: "Первый взнос", value: formatMoney(down) }
      : null,
    months !== undefined
      ? { label: "Срок", value: `${formatNumber(months)} мес.` }
      : null,
    rate !== undefined
      ? { label: "Ставка", value: `${formatNumber(rate)}%` }
      : null,
  ].filter((item) => item !== null);

  return (
    <Callout tone="note" title="Платёж в месяц">
      <Stack gap="2">
        <Text size="xl" weight="semibold">
          {monthly !== undefined ? formatMoney(Math.round(monthly)) : "—"}
        </Text>
        {items.length > 0 ? (
          <DescriptionList items={items} columns={2} />
        ) : null}
      </Stack>
    </Callout>
  );
}

function SourcesBlock({ props }: { props: Props }) {
  const sources = recs(props.items)
    .map((item) => {
      const title = str(item.title);
      const url = safeHref(item.url);
      return url ? { url, title: title || url } : null;
    })
    .filter((item) => item !== null);

  if (sources.length === 0) return null;

  return <Sources sources={sources} />;
}

function Actions({
  props,
  onAction,
}: {
  props: Props;
  onAction: (query: string) => void;
}) {
  const items = recs(props.items).filter(
    (item) => str(item.label) && str(item.query),
  );

  if (items.length === 0) return null;

  return (
    <Stack direction="row" gap="2" wrap>
      {items.map((item, index) => (
        <Button
          key={index}
          size="s"
          variant="outline"
          onClick={() => onAction(str(item.query))}
        >
          {str(item.label)}
        </Button>
      ))}
    </Stack>
  );
}

function Notice({ props }: { props: Props }) {
  const title = str(props.title);
  const text = str(props.text);
  const tone = str(props.tone);

  if (!title && !text) return null;

  return (
    <Callout
      tone={
        tone === "warning" ? "warning" : tone === "success" ? "success" : "info"
      }
      title={title || undefined}
    >
      {text}
    </Callout>
  );
}

type Renderer = (
  props: Props,
  ctx: { onAction: (query: string) => void },
) => ReactNode;

const registry: Record<string, Renderer> = {
  carCard: (props) => <CarCard props={props} />,
  carGrid: (props) => <CarGrid props={props} />,
  specs: (props) => <Specs props={props} />,
  financing: (props) => <Financing props={props} />,
  sources: (props) => <SourcesBlock props={props} />,
  actions: (props, { onAction }) => (
    <Actions props={props} onAction={onAction} />
  ),
  notice: (props) => <Notice props={props} />,
};

export function A2ui({
  blocks,
  onAction,
}: {
  blocks?: A2uiBlock[];
  onAction: (query: string) => void;
}) {
  if (!Array.isArray(blocks) || blocks.length === 0) return null;

  return (
    <Stack gap="3">
      {blocks.map((block, index) => {
        if (!block || typeof block.type !== "string") return null;
        const render = registry[block.type];
        if (!render) return null;
        try {
          return (
            <div key={`${block.type}-${index}`}>
              {render(block.props ?? {}, { onAction })}
            </div>
          );
        } catch {
          return null;
        }
      })}
    </Stack>
  );
}
