export const schema = {
  provider: { type: 'postgresql' },
  plugins: {},
  models: {
    User: {
      name: 'User',
      fields: {
        id: { name: 'id', type: 'String', id: true },
        email: { name: 'email', type: 'String' },
      },
      idFields: ['id'],
      uniqueFields: { id: { type: 'String' }, email: { type: 'String' } },
    },
  },
} as const
