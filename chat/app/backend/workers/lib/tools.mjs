// The tools the agent offers the model, as OpenAI-compatible function definitions. A tool that changes the
// conversation has `approval`, which says what a member is asked to approve where the conversation asks for approval.

export const TOOL_DEFS = [
  {
    name: 'search_messages',
    description: 'Search messages in this conversation by word prefix and return matching excerpts.',
    mutating: false,
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Search words (1..100 chars)' } },
      required: ['query'],
    },
  },
  {
    name: 'summarize_thread',
    description: 'Summarize the recent messages in this conversation.',
    mutating: false,
    parameters: {
      type: 'object',
      properties: { count: { type: 'integer', description: 'How many recent messages to include (default 15)' } },
    },
  },
  {
    name: 'get_conversation_info',
    description: 'Inspect the conversation title, members, active polls, and remembered facts.',
    mutating: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'remember',
    description: 'Save a persistent fact in this conversation’s agent memory.',
    mutating: false,
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Short fact key (1..64 chars)' },
        value: { type: 'string', description: 'Fact value (1..1000 chars)' },
      },
      required: ['key', 'value'],
    },
  },
  {
    name: 'forget',
    description: 'Delete a remembered fact from this conversation’s agent memory.',
    mutating: false,
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Fact key to remove' } },
      required: ['key'],
    },
  },
  {
    name: 'create_poll',
    description: 'Create an interactive poll message in this conversation.',
    approval: args => `Create poll “${String(args?.question ?? '').slice(0, 100)}”`,
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Poll question (1..200 chars)' },
        choices: { type: 'array', items: { type: 'string' }, description: '2 to 12 choices' },
        multiple: { type: 'boolean', description: 'Allow selecting multiple choices' },
      },
      required: ['question', 'choices'],
    },
  },
  {
    name: 'schedule_message',
    description: 'Schedule a message to be sent in this conversation after a delay.',
    approval: args => `Schedule message in ${args?.delayMinutes ?? '?'} min: “${String(args?.body ?? '').slice(0, 80)}”`,
    parameters: {
      type: 'object',
      properties: {
        body: { type: 'string', description: 'Message text to send later' },
        delayMinutes: { type: 'integer', description: 'Minutes from now (1..10080)' },
      },
      required: ['body', 'delayMinutes'],
    },
  },
  {
    name: 'react_to_message',
    description: 'Add a reaction to a message in this conversation.',
    mutating: false,
    parameters: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'Target message id' },
        kind: { type: 'string', enum: ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question', 'emoji'] },
        emoji: { type: 'string', description: 'Required when kind is emoji' },
      },
      required: ['messageId', 'kind'],
    },
  },
];

/** What each tool that changes the conversation asks a member to approve, by the tool's name */
export const APPROVALS = new Map(TOOL_DEFS.filter(t => t.approval).map(t => [t.name, t.approval]));
