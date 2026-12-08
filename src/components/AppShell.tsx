import { useEffect, useState } from 'react';
import { Content, Header, HeaderGlobalAction, HeaderGlobalBar, HeaderMenuButton, HeaderName, HeaderPanel, SideNav, SideNavDivider, SideNavItems, SideNavLink, SkipToContent, Switcher, SwitcherDivider, SwitcherItem } from '@carbon/react';
import { Add, Asleep, Light, Model, UserAvatar } from '@carbon/icons-react';
import type { DocumentRef } from '../api/client';
import { useSession } from '../state/session';
import { useThemePreference } from '../state/theme';
import Conversation from './Conversation';
import HelpPage from './HelpPage';
import { hasSeenHelp, markHelpSeen } from './helpSeen';
import DocumentView from './DocumentView';
import DeploymentsPage from '../pages/DeploymentsPage';
import RecordsPage from './RecordsPage';
import CostPage from './CostPage';
import SettingsPage from './SettingsPage';
import { MODEL_NAMES } from './keyField';

const VIEW_TITLES = {
  chat: 'Conversation',
  help: 'Help',
  settings: 'Settings',
  records: 'Records',
  cost: 'Approvals and cost',
  deployments: 'Deployments',
  document: 'Document',
} as const;

const NAV_PAGES = [
  ['settings', 'Settings'],
  ['deployments', 'Deployments'],
  ['records', 'Records'],
  ['cost', 'Approvals and cost'],
  ['help', 'Help'],
] as const;

// Carbon's SwitcherItem renders a link by default; its types do not list `as`, which it passes on to the element.
const AS_BUTTON = { as: 'button', type: 'button' };
const AS_TEXT = { as: 'div' };

export default function AppShell() {
  const { identity, accountName, readAs, models, tasks, activeTask, model, claude, switchModel, switchClaudeModel, newTask, selectTask } = useSession();
  // Only the models that have a key in the app's configuration are offered.
  const others = models.filter((m) => m !== model);
  // Claude comes in tiers. The task on screen shows its own; the others can be picked for a new task.
  const shown = activeTask?.model ?? model;
  const shownClaude = activeTask?.claudeModel ?? claude.current;
  const claudeLabel = (id: string) => claude.choices.find((c) => c.id === id)?.label;
  // The help is the first page a person sees, once for each person on this browser.
  const [firstRun] = useState(() => !hasSeenHelp(identity?.iamId));
  const [view, setView] = useState<'chat' | 'help' | 'settings' | 'records' | 'cost' | 'deployments' | 'document'>(firstRun ? 'help' : 'chat');
  // A clicked example question waits here until the conversation puts it in the input. `n` makes a repeat click count.
  const [prefill, setPrefill] = useState<{ text: string; n: number } | null>(null);
  const [backTo, setBackTo] = useState<'chat' | 'deployments'>('chat');
  const [doc, setDoc] = useState<(DocumentRef & { title: string }) | null>(null);

  const { theme, setChoice } = useThemePreference();
  const [navOpen, setNavOpen] = useState(false);
  // One header panel is open at a time: the model choice or the account.
  const [panel, setPanel] = useState<'model' | 'account' | null>(null);
  const togglePanel = (next: 'model' | 'account') => setPanel((p) => (p === next ? null : next));
  const pick = (choose: () => void) => {
    choose();
    setPanel(null);
  };
  // Each page names itself in the browser tab, so a person with several tabs can tell them apart.
  const pageTitle = view === 'document' && doc ? doc.title : VIEW_TITLES[view];
  useEffect(() => {
    document.title = `${pageTitle} - Account Assistant`;
  }, [pageTitle]);

  // Picking a destination closes the navigation where it is a drawer (narrow windows).
  function go(next: () => void) {
    next();
    setNavOpen(false);
  }

  useEffect(() => {
    if (firstRun) markHelpSeen(identity?.iamId);
  }, [firstRun, identity?.iamId]);

  function pickExample(text: string) {
    newTask();
    setView('chat');
    setPrefill((p) => ({ text, n: (p?.n ?? 0) + 1 }));
  }

  return (
    <div className="shell">
      <Header aria-label="IBM Cloud Account Assistant">
        <SkipToContent href="#main-content" />
        <HeaderMenuButton
          aria-label={navOpen ? 'Close menu' : 'Open menu'}
          isActive={navOpen}
          onClick={() => setNavOpen((o) => !o)}
          aria-expanded={navOpen}
        />
        <HeaderName prefix="IBM Cloud" href="#" onClick={(e: React.MouseEvent) => e.preventDefault()}>
          <strong>Account Assistant</strong>
        </HeaderName>
        <HeaderGlobalBar className="shell__bar">
          <HeaderGlobalAction
            aria-label="Choose model"
            aria-expanded={panel === 'model'}
            tooltipAlignment="end"
            isActive={panel === 'model'}
            onClick={() => togglePanel('model')}
          >
            <Model size={20} />
          </HeaderGlobalAction>
          <HeaderGlobalAction
            aria-label={`Account: ${accountName}`}
            aria-expanded={panel === 'account'}
            tooltipAlignment="end"
            isActive={panel === 'account'}
            onClick={() => togglePanel('account')}
          >
            <UserAvatar size={20} />
          </HeaderGlobalAction>
          <HeaderGlobalAction
            aria-label={theme === 'g100' ? 'Switch to light theme' : 'Switch to dark theme'}
            tooltipAlignment="end"
            onClick={() => setChoice(theme === 'g100' ? 'light' : 'dark')}
          >
            {theme === 'g100' ? <Light size={20} /> : <Asleep size={20} />}
          </HeaderGlobalAction>
        </HeaderGlobalBar>
        <HeaderPanel aria-label="Model" expanded={panel === 'model'} onHeaderPanelFocus={() => setPanel(null)}>
          <Switcher aria-label="Model">
            <SwitcherItem {...AS_TEXT} aria-label={`Answering: ${MODEL_NAMES[shown]}`}>
              {MODEL_NAMES[shown]}
            </SwitcherItem>
            {shown === 'claude' && claudeLabel(shownClaude) && (
              <SwitcherItem {...AS_TEXT} aria-label={`Claude model: ${claudeLabel(shownClaude)}`}>
                {claudeLabel(shownClaude)}
              </SwitcherItem>
            )}
            <SwitcherDivider />
            {shown === 'claude' &&
              claude.choices
                .filter((c) => c.id !== shownClaude)
                .map((c) => (
                  <SwitcherItem key={c.id} {...AS_BUTTON} aria-label={`Use ${c.label}`} onClick={() => pick(() => switchClaudeModel(c.id))}>
                    Use {c.label}
                  </SwitcherItem>
                ))}
            {others.map((other) => (
              <SwitcherItem key={other} {...AS_BUTTON} aria-label={`Use ${MODEL_NAMES[other]}`} onClick={() => pick(() => switchModel(other))}>
                Use {MODEL_NAMES[other]}
              </SwitcherItem>
            ))}
          </Switcher>
        </HeaderPanel>
        <HeaderPanel aria-label="Account" expanded={panel === 'account'} onHeaderPanelFocus={() => setPanel(null)}>
          <Switcher aria-label="Account">
            <SwitcherItem {...AS_TEXT} aria-label={`Account ${accountName}`}>
              {accountName}
            </SwitcherItem>
            {readAs && (
              <SwitcherItem {...AS_TEXT} aria-label={`Commands run as ${readAs} (read-only)`}>
                {`Commands run as ${readAs} (read-only)`}
              </SwitcherItem>
            )}
          </Switcher>
        </HeaderPanel>
      </Header>
      <SideNav aria-label="Side navigation" expanded={navOpen} onOverlayClick={() => setNavOpen(false)} onSideNavBlur={() => setNavOpen(false)}>
        <SideNavItems>
          <li className="shell__side-title shell__side-title--nav">Account Assistant</li>
          <SideNavLink as="button" type="button" renderIcon={Add} onClick={() => go(() => { setView('chat'); newTask(); })}>
            New task
          </SideNavLink>
          {NAV_PAGES.map(([id, label]) => {
            const current = view === id || (id === 'deployments' && view === 'document');
            return (
              <SideNavLink key={id} as="button" type="button" isActive={current} aria-current={current ? 'page' : undefined} onClick={() => go(() => setView(id))}>
                {label}
              </SideNavLink>
            );
          })}
          <SideNavDivider />
          <li className="shell__side-title">Your tasks</li>
          {tasks.map((t) => (
            <SideNavLink
              key={t.id}
              as="button"
              type="button"
              isActive={view === 'chat' && t.id === activeTask?.id}
              aria-current={t.id === activeTask?.id ? 'true' : undefined}
              onClick={() => go(() => { setView('chat'); selectTask(t.id); })}
            >
              {t.title}
            </SideNavLink>
          ))}
        </SideNavItems>
      </SideNav>
      <Content id="main-content" className="shell__content">
        {view === 'help' ? (
          <HelpPage onPick={pickExample} />
        ) : view === 'settings' ? (
          <SettingsPage />
        ) : view === 'records' ? (
          <RecordsPage />
        ) : view === 'cost' ? (
          <CostPage />
        ) : view === 'deployments' ? (
          <DeploymentsPage onOpenDocument={(d) => { setDoc(d); setBackTo('deployments'); setView('document'); }} />
        ) : view === 'document' && doc ? (
          <DocumentView doc={doc} parent={VIEW_TITLES[backTo]} onBack={() => setView(backTo)} />
        ) : (
          <Conversation prefill={prefill} onPrefillUsed={() => setPrefill(null)} onOpenDocument={(d) => { setDoc(d); setBackTo('chat'); setView('document'); }} />
        )}
      </Content>
    </div>
  );
}
