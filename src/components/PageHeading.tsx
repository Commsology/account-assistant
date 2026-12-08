import { Breadcrumb, BreadcrumbItem, Column, Grid } from '@carbon/react';

export type Crumb = { label: string; onClick: () => void };

type Props = {
  /** The page's one h1. */
  title: string;
  description?: string;
  /** The pages above this one, nearest last. The current page is the title and is added by this component. */
  breadcrumbs?: Crumb[];
};

/** The header every page shows: an optional breadcrumb, the h1 and a description, laid out on the Carbon grid. */
export default function PageHeading({ title, description, breadcrumbs }: Props) {
  return (
    <header className="page-header">
      <Grid fullWidth>
        <Column sm={4} md={8} lg={12}>
          {breadcrumbs && breadcrumbs.length > 0 && (
            <Breadcrumb noTrailingSlash={false}>
              {breadcrumbs.map((c) => (
                <BreadcrumbItem
                  key={c.label}
                  href="#"
                  onClick={(e: React.MouseEvent) => {
                    e.preventDefault();
                    c.onClick();
                  }}
                >
                  {c.label}
                </BreadcrumbItem>
              ))}
              <BreadcrumbItem aria-current="page">{title}</BreadcrumbItem>
            </Breadcrumb>
          )}
          <h1 className="page-header__title">{title}</h1>
          {description && <p className="page-header__description">{description}</p>}
        </Column>
      </Grid>
    </header>
  );
}
