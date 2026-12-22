// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { expect, test } from '@jupyterlab/galata';

const PANEL = '#jp-notebook-packages';

test.describe('Packages panel', () => {
  test.beforeEach(async ({ page }) => {
    await page.notebook.createNew();
  });

  test('should list the packages of the notebook', async ({ page }) => {
    await page.sidebar.openTab('jp-notebook-packages');
    const panel = page.locator(PANEL);
    await expect(panel.getByText('ipykernel', { exact: true })).toBeVisible();
    expect(
      await panel.locator('.jp-PackagesHeader-top').screenshot()
    ).toMatchSnapshot('notebook-packages-header.png');
  });

  test('should offer to add a package', async ({ page }) => {
    await page.sidebar.openTab('jp-notebook-packages');
    const panel = page.locator(PANEL);
    await panel.getByRole('button', { name: 'Add a package by name' }).click();
    await expect(panel.getByLabel('Package name')).toBeVisible();
    await expect(panel.getByLabel('Version (optional)')).toBeVisible();
    await expect(
      panel.getByRole('button', { name: 'Add', exact: true })
    ).toBeVisible();
  });

  test('should say when no notebook is open', async ({ page }) => {
    await page.sidebar.openTab('jp-notebook-packages');
    await page.notebook.close(true);
    const panel = page.locator(PANEL);
    await expect(
      panel.getByText('Open a notebook to see its packages.')
    ).toBeVisible();
    await expect(panel.locator('li')).toHaveCount(0);
  });

  test('should offer to change a package', async ({ page }) => {
    await page.sidebar.openTab('jp-notebook-packages');
    const row = page.locator(`${PANEL} li`).filter({
      has: page.getByText('ipykernel', { exact: true })
    });
    await row.hover();
    await expect(
      row.getByRole('button', { name: 'Update ipykernel' })
    ).toBeVisible();
    await expect(
      row.getByRole('button', { name: 'Change the version of ipykernel' })
    ).toBeVisible();
  });

  test('should not offer to remove an essential package', async ({ page }) => {
    await page.sidebar.openTab('jp-notebook-packages');
    const row = page.locator(`${PANEL} li`).filter({
      has: page.getByText('ipykernel', { exact: true })
    });
    await expect(row.getByRole('button', { name: 'Remove' })).toBeDisabled();
    await expect(row.getByText('Needed by the notebook')).toBeVisible();
  });
});
