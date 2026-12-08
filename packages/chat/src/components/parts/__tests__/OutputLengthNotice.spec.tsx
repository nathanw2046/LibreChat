/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import { ChatContext } from '../../../react/chat/context';
import OutputLengthNotice from '../OutputLengthNotice';

const TRANSLATIONS: Record<string, string> = {
  com_ui_output_length_title: 'Response reached the output length limit',
  com_ui_output_length_body: 'The response was truncated at the maximum output length.',
  com_ui_output_length_continue: 'Continue generating',
  com_ui_output_length_continue_prompt: 'Continue from where you stopped.',
  com_ui_output_length_dismiss: 'Dismiss output length notice',
};

jest.mock('@librechat/client', () => ({
  useLocalize: () => (key: string) => TRANSLATIONS[key] ?? key,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  TooltipAnchor: ({ render: el }: { render: React.ReactElement }) => el,
}));

describe('OutputLengthNotice', () => {
  const message = {
    messageId: 'resp-length-1',
    unfinished: true,
    finish_reason: 'length',
  } as TMessage;

  it('renders notice and calls chat.ask with empty overrides on continue click', () => {
    const ask = jest.fn();
    render(
      <ChatContext.Provider
        value={
          {
            ask,
            readOnly: false,
            isSubmitting: false,
            latestMessageId: 'resp-length-1',
          } as never
        }
      >
        <OutputLengthNotice message={message} />
      </ChatContext.Provider>,
    );

    expect(screen.getByText(TRANSLATIONS.com_ui_output_length_title)).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: TRANSLATIONS.com_ui_output_length_continue });
    fireEvent.click(btn);
    expect(ask).toHaveBeenCalledWith(
      { text: TRANSLATIONS.com_ui_output_length_continue_prompt },
      {
        overrideFiles: [],
        overrideManualSkills: [],
        overrideQuotes: [],
        overrideReasoning: null,
      },
    );
  });

  it('hides action button when not the latest message and allows dismissing', () => {
    render(
      <ChatContext.Provider
        value={
          {
            ask: jest.fn(),
            readOnly: false,
            isSubmitting: false,
            latestMessageId: 'other-message',
          } as never
        }
      >
        <OutputLengthNotice message={message} />
      </ChatContext.Provider>,
    );

    expect(
      screen.queryByRole('button', { name: TRANSLATIONS.com_ui_output_length_continue }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: TRANSLATIONS.com_ui_output_length_dismiss }),
    );
    expect(screen.queryByText(TRANSLATIONS.com_ui_output_length_title)).not.toBeInTheDocument();
  });
});
