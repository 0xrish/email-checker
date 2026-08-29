import prettier from 'eslint-config-prettier';

import apify from '@apify/eslint-config/ts.js';
import globals from 'globals';
import tsEslint from 'typescript-eslint';

// eslint-disable-next-line import/no-default-export
export default [
    {
        ignores: [
            '**/dist',
            'eslint.config.mjs',
            'mock-server.js',
            'node-addon/**',
            'storage/**',
            'backend/**',
            'core/**',
            'cli/**',
            'sqs/**',
            'rabbitmq/**',
            'ci/**',
            'docs/**',
            '.sqlx/**',
        ],
    },
    ...apify,
    prettier,
    {
        languageOptions: {
            parser: tsEslint.parser,
            parserOptions: {
                project: 'tsconfig.json',
            },
            globals: {
                ...globals.node,
                ...globals.jest,
            },
        },
        plugins: {
            '@typescript-eslint': tsEslint.plugin,
        },
        rules: {
            'no-console': 0,
        },
    },
];
