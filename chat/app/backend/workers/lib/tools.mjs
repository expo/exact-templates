// The tools the agent offers the model, as OpenAI-compatible function definitions. A tool that changes the
// conversation has `approval`, which says what a member is asked to approve where the conversation asks for approval.
// `doing`, `done` and `verb` say what the tool does in plain words, for the status line while it runs and the steps
// an answer shows: a person never sees a tool's name.

export const TOOL_DEFS = [
  {
    name: 'search_messages',
    doing: 'Searching the conversation',
    done: 'Searched the conversation',
    verb: 'search the conversation',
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
    doing: 'Reading the conversation',
    done: 'Read the conversation',
    verb: 'read the conversation',
    description: 'Summarize the recent messages in this conversation.',
    mutating: false,
    parameters: {
      type: 'object',
      properties: { count: { type: 'integer', description: 'How many recent messages to include (default 15)' } },
    },
  },
  {
    name: 'get_conversation_info',
    doing: 'Looking at the conversation',
    done: 'Looked at the conversation',
    verb: 'look at the conversation',
    description: 'Inspect the conversation title, members, active polls, and remembered facts.',
    mutating: false,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'remember',
    doing: 'Remembering',
    done: 'Remembered it',
    verb: 'remember it',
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
    doing: 'Forgetting',
    done: 'Forgot it',
    verb: 'forget it',
    description: 'Delete a remembered fact from this conversation’s agent memory.',
    mutating: false,
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Fact key to remove' } },
      required: ['key'],
    },
  },
  {
    name: 'make_app',
    doing: 'Making the app',
    done: 'Made the app',
    verb: 'make the app',
    description: 'Build an app or game that runs in this conversation, natively, with Exact. Use it whenever the person asks for something to play, tap, drag, set or watch: a game, tool, calculator, timer, tracker, quiz, simulation or visualization. It takes a few minutes and attaches the app under your reply; then say in a sentence or two what you made. Call it once per answer, and if it fails, do not call it again: say what went wrong. To change the app you made last, set revise and say what to change.',
    mutating: false,
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'What to build or change, with every detail the person gave' },
        revise: { type: 'boolean', description: 'Change the last app in this conversation instead of making a new one' },
      },
      required: ['request'],
    },
  },
  {
    name: 'create_poll',
    doing: 'Making a poll',
    done: 'Made a poll',
    verb: 'make a poll',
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
    doing: 'Scheduling a message',
    done: 'Scheduled a message',
    verb: 'schedule a message',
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
    doing: 'Reacting',
    done: 'Reacted to a message',
    verb: 'react to a message',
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

/** What a tool does in plain words, by its name; a name the agent does not offer reads as a generic step */
export function phrases(name) {
  const tool = TOOL_DEFS.find(t => t.name === name);
  return tool ? { doing: tool.doing, done: tool.done, verb: tool.verb } : { doing: 'Working', done: 'Took a step', verb: 'take that step' };
}
