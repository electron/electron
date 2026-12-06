{
  'targets': [
    {
      'target_name': 'libpreinit_interposers',
      'conditions': [
        ['OS=="linux"', {
          'type': 'shared_library',
          'sources': ['src/preinit.c'],
          'ldflags': ['-Wl,-z,initfirst'],
        }, {
          'type': 'none',
        }],
      ],
    },
  ],
}
