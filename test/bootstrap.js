'use strict';

/**
 * Test bootstrap: intercept `require('vscode')` to return the local mock so the
 * extension can be loaded and exercised outside of VS Code.
 */

const Module = require('module');
const path = require('path');
const mockVscode = require('./mock-vscode');

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'vscode') {
        return mockVscode;
    }
    return originalLoad.apply(this, arguments);
};

const extensionPath = path.join(__dirname, '..', 'dist', 'extension.js');
const {activate} = require(extensionPath);

// Register the extension's custom-event handler once during load.
const context = {subscriptions: []};
activate(context);

module.exports = {
    vscode: mockVscode,
    activate,
    context,
};
