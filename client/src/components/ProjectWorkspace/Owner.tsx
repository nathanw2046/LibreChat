import { useId, useLayoutEffect, useRef } from 'react';
import { Folder, FolderPlus } from 'lucide-react';
import { Alert, Button, Dropdown, EmptyState, Input, Label } from '@librechat/client';
import type { ComponentProps } from 'react';
import useLocalize from '~/hooks/useLocalize';
import Personal from './Personal';
import useDraft from './useDraft';

type Files = ComponentProps<typeof Personal>;
type Ready = {
  state: 'ready';
  revision: string;
  /** Only personal projects the owner can currently see. Names are not unique. */
  projects: readonly { id: string; name: string }[];
  current?: Extract<Files['view'], { state: 'ready' }>;
  turn?: Files['turn'];
  onCreate?: (name: string) => void;
  /** Open this project's files without starting a conversation. */
  onOpen?: (projectId: string) => void;
};

export type OwnerProps = {
  /** Independently supplied by the host. Rotate on owner/access changes and every
   * definitive navigation, create or retry result, including repeated failures. */
  expected: { revision: string; current?: Files['expected'] };
  labels: Files['labels'] & { error: string };
  view:
    | { state: 'disabled' | 'loading' | 'revoked' }
    | { state: 'error'; revision: string; onRetry?: () => void }
    | Ready;
};

function matches(view: Ready, expected: OwnerProps['expected']) {
  const projects = new Map<string, string>();
  for (const { id, name } of view.projects) {
    if (!id.trim() || !name.trim() || projects.has(id)) {
      return false;
    }
    projects.set(id, name);
  }
  const scope = expected.current;
  const current = view.current;
  if (!scope || !current) {
    return !scope && !current;
  }
  return (
    !!scope.revision.trim() &&
    !!scope.conversation.trim() &&
    current.project.mode === 'personal' &&
    current.project.id === scope.project &&
    projects.get(scope.project) === current.project.name &&
    current.conversation === scope.conversation &&
    current.revision === scope.revision
  );
}

const nameLimit = 255;

function Create({ onCreate }: { onCreate: (name: string) => void }) {
  const localize = useLocalize();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useDraft<string | null>(null);
  const editing = name !== null;
  const normalized = (name ?? '').normalize('NFC').trim();
  // HTML maxLength counts UTF-16 units, not Unicode code points.
  const length = [...normalized].length;
  const forbidden = normalized.match(/\p{C}/u)?.[0].codePointAt(0);
  let warning = '';
  if (forbidden !== undefined) {
    warning = localize('com_ui_remove_var', {
      0: 'U+' + forbidden.toString(16).toUpperCase().padStart(4, '0'),
    });
  } else if (length > nameLimit) {
    warning = localize('com_ui_skill_name_too_long', { 0: nameLimit });
  } else if (name && !normalized) {
    warning = localize('com_ui_skill_name_required');
  }
  const valid = length > 0 && length <= nameLimit && forbidden === undefined;
  useLayoutEffect(() => {
    if (editing) {
      input.current?.focus();
    }
  }, [editing]);
  const cancel = () => {
    setName(null);
    trigger.current?.focus();
  };
  return (
    <div className="space-y-2">
      <Button
        ref={trigger}
        type="button"
        size="compact"
        variant="outline"
        aria-expanded={editing}
        onClick={() => (editing ? cancel() : setName(''))}
      >
        <FolderPlus className="size-4" aria-hidden />
        {localize('com_ui_new_project')}
      </Button>
      {name !== null && (
        <form
          className="bg-surface-secondary space-y-2 rounded-lg p-3"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              cancel();
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (valid) {
              onCreate(normalized);
            }
          }}
        >
          <Label htmlFor={id}>{localize('com_ui_project_name')}</Label>
          <Input
            ref={input}
            id={id}
            autoComplete="off"
            aria-invalid={!!warning}
            aria-describedby={id + '-hint'}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <p id={id + '-hint'} className="text-text-secondary text-xs">
            <span role="alert" className="text-status-warning">
              {warning}
            </span>{' '}
            <span className="tabular-nums">
              {length} / {nameLimit}
            </span>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="compact" variant="outline" onClick={cancel}>
              {localize('com_ui_cancel')}
            </Button>
            <Button type="submit" size="compact" disabled={!valid}>
              {localize('com_ui_create_project')}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function Projects({ view, send }: { view: Ready; send: (action: () => void) => void }) {
  const localize = useLocalize();
  const { current, projects, onCreate, onOpen } = view;
  const title = localize(current ? 'com_ui_change_project' : 'com_ui_open_project');
  const options = projects
    .map(({ id, name }, index) => ({
      value: id,
      label: projects.some((item) => item.id !== id && item.name === name)
        ? name + ' · ' + (index + 1)
        : name,
    }))
    .filter((item) => item.value !== current?.project.id);
  return (
    <nav aria-label={localize('com_ui_projects')} className="min-w-0 space-y-2">
      {!projects.length && <EmptyState icon={Folder} title={localize('com_ui_no_projects')} />}
      {onOpen && options.length > 0 && (
        <Dropdown
          ariaLabel={title}
          placeholder={title}
          className="min-w-0"
          triggerClassName="w-full"
          variant="field"
          portal={false}
          sameWidth
          value=""
          options={options}
          onChange={(id) => {
            if (options.some((item) => item.value === id)) {
              send(() => onOpen(id));
            }
          }}
        />
      )}
      {onCreate && <Create onCreate={(name) => send(() => onCreate(name))} />}
    </nav>
  );
}

function ScopedOwner({ expected, view, labels }: OwnerProps) {
  const localize = useLocalize();
  const lock = useRef(false);
  const [pending, setPending] = useDraft(false);
  const send = (action: () => void) => {
    if (lock.current) {
      return;
    }
    lock.current = true;
    setPending(true);
    action();
  };

  const scoped =
    'revision' in view && expected.revision.trim() && view.revision === expected.revision
      ? view
      : undefined;
  const active =
    !pending && scoped?.state === 'ready' && matches(scoped, expected) ? scoped : undefined;
  const content = () => {
    if (view.state === 'disabled') {
      return null;
    }
    if (view.state === 'loading') {
      return <p role="status">{localize('com_ui_loading')}</p>;
    }
    if (!scoped) {
      return <Alert variant="warning">{labels.revoked}</Alert>;
    }
    if (pending) {
      return <p role="status">{localize('com_ui_loading')}</p>;
    }
    if (scoped.state === 'error') {
      const retry = scoped.onRetry;
      return (
        <Alert variant="error">
          <p>{labels.error}</p>
          {retry && (
            <Button type="button" variant="outline" size="compact" onClick={() => send(retry)}>
              {localize('com_ui_retry')}
            </Button>
          )}
        </Alert>
      );
    }
    if (!active) {
      return <Alert variant="warning">{labels.revoked}</Alert>;
    }
    const scope = expected.current;
    return (
      <Projects
        key={JSON.stringify([scope?.project, scope?.conversation, scope?.revision])}
        view={active}
        send={send}
      />
    );
  };

  return (
    <>
      {content()}
      {expected.current && (
        <Personal
          expected={expected.current}
          labels={labels}
          view={active?.current ?? { state: 'disabled' }}
          turn={active?.turn}
        />
      )}
    </>
  );
}

/** The host owns current authorization, creation keys and reconciliation of the original intent. */
export default function Owner(props: OwnerProps) {
  return <ScopedOwner key={props.expected.revision} {...props} />;
}
