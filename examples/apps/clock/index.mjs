/** @type {import('qiuyue-digital-life/app-sdk').AppDefinition} */
export default {
  id: 'clock',
  apiVersion: 3,
  setup(ctx) {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: ctx.settings.timeZone,
      dateStyle: 'full',
      timeStyle: 'long',
    });
    ctx.tool({
      name: 'clock_read',
      description: 'Read the current local date and time.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      readOnly: true,
      review: true,
      execute(_args, call) {
        return call.record('reading', { time: format.format(new Date()) });
      },
    });
  },
};
