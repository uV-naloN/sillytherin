"""Run the panel actions that work on a project, and keep its open panels up to date."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from sillytherin_agent.agent.ports import ChatState
from sillytherin_agent.api.broadcast.open_chats import (
    ChatRegistry,
    SessionWorkspaceLink,
)
from sillytherin_agent.api.broadcast.panels import PanelRegistry, skip_session
from sillytherin_agent.api.handlers.panel import datasets as dataset_handlers
from sillytherin_agent.api.handlers.panel import notebook as notebook_handlers
from sillytherin_agent.api.handlers.panel import projects as project_handlers
from sillytherin_agent.api.handlers.panel.payloads import read_payload
from sillytherin_agent.features.datasets.service.downloads import DatasetService
from sillytherin_agent.features.kaggle.service import KaggleAccountService, OpenBrowser
from sillytherin_agent.features.llm_provider.service import LlmProviderService
from sillytherin_agent.features.notebook.schemas import NotebookProps
from sillytherin_agent.features.notebook.service import NotebookService
from sillytherin_agent.features.projects import service as project_service
from sillytherin_agent.features.projects.service import session_project
from sillytherin_agent.features.provider_keys.service import ProviderKeyService
from sillytherin_agent.features.web.service import SearchService
from sillytherin_agent.shared.errors import WorkspaceError

if TYPE_CHECKING:  # the objects are built in bootstrap and only passed through here
    from sillytherin_agent.features.datasets.clients.kaggle import (
        KaggleDatasetDownloads,
    )
    from sillytherin_agent.features.datasets.tools.describe import ChatLooks
    from sillytherin_agent.features.kaggle.clients.my_datasets import MyKaggleDatasets

log = logging.getLogger(__name__)
ActionResult = dict[str, Any]


class PanelActions:
    """Coordinate the workspace actions, its panel subscriptions, and the Kaggle controls."""

    def __init__(
        self,
        notebook: NotebookService,
        datasets: DatasetService,
        panels: PanelRegistry,
        chats: ChatRegistry,
        looked: ChatLooks,
        kaggle_account: KaggleAccountService,
        my_kaggle_datasets: MyKaggleDatasets,
        kaggle_downloads: KaggleDatasetDownloads,
        open_browser: OpenBrowser,
        provider_keys: ProviderKeyService,
        search: SearchService,
        llm_provider: LlmProviderService | None = None,
    ) -> None:
        self.notebook = notebook
        self.datasets = datasets
        self.panels = panels
        self.chats = chats
        self.looked = looked
        self.kaggle_account = kaggle_account
        self.my_kaggle_datasets = my_kaggle_datasets
        self.kaggle_downloads = kaggle_downloads
        self.open_browser = open_browser
        self.provider_keys = provider_keys
        self.search = search
        self.llm_provider = llm_provider
        self._dataset_actions = dataset_handlers.project_dataset_actions(datasets)

    def project_for(self, session: ChatState) -> str:
        return session_project(session, self.notebook.root)

    async def dispatch(
        self, session: ChatState, name: str, payload: object
    ) -> ActionResult:
        """Validate the action, then resolve its project from the chat."""
        clean_payload = read_payload(name, payload)
        if name == "kg_list_my_datasets":
            return (await self.my_kaggle_datasets.list_owned()).to_page()
        if name == "nb_list_projects":
            return {
                "projects": project_service.list_project_refs(self.notebook.root),
                "current": self.project_for(session),
            }
        session_action = project_handlers.PANEL_ACTIONS.get(name)
        if session_action is not None:
            return dict(await session_action(self.notebook, session, clean_payload))

        project_id = self.project_for(session)
        dataset_action = self._dataset_actions.get(name)
        if dataset_action is not None:
            await dataset_action(project_id, clean_payload["dataset_id"])
            return dict(await self.notebook.props(project_id))
        return dict(
            await notebook_handlers.PANEL_ACTIONS[name](
                self.notebook, project_id, clean_payload
            )
        )

    async def handle(
        self, session: ChatState, name: str, payload: object
    ) -> ActionResult:
        """On rejection, send the latest panel props with the error banner."""
        try:
            return await self.dispatch(session, name, payload)
        except WorkspaceError as error:
            try:
                return dict(await self.notebook.props(self.project_for(session), error))
            except WorkspaceError:
                return {"error": {"code": error.code, "message": error.message}}
        except Exception:
            log.exception("Notebook action %s failed", name)
            error = WorkspaceError("INTERNAL", "Something went wrong; see the app log.")
            return dict(await self.notebook.props(self.project_for(session), error))

    async def run_panel_action(
        self, workspace_binding: SessionWorkspaceLink, name: str, payload: object
    ) -> ActionResult:
        """Apply an action and update the panel subscription when the project changes."""
        session = workspace_binding.state
        token = (
            skip_session.set(session.session_id)
            if name in notebook_handlers.EDIT_ACTIONS
            else None
        )
        try:
            result = await self.handle(session, name, payload)
        finally:
            if token is not None:
                skip_session.reset(token)
        if (
            project_handlers.moved_to_another_project(name, result)
            and self.project_for(session) == result["project"]["id"]
        ):
            self.panels.open(
                result["project"]["id"], session.session_id, workspace_binding.panel
            )
            if name == "nb_switch_project":
                await dataset_handlers.toast_missing_created_files(
                    self.datasets,
                    result["project"]["id"],
                    workspace_binding.toaster.show_toast,
                )
        return result

    async def open_chat(self, workspace_binding: SessionWorkspaceLink) -> NotebookProps:
        """Register an opened chat and return its current panel props."""
        session = workspace_binding.state
        project_id = self.project_for(session)
        dataset_handlers.list_created_datasets_now(self.datasets, project_id)
        props = await self.notebook.props(project_id)
        self.panels.open(project_id, session.session_id, workspace_binding.panel)
        self.chats.register(workspace_binding)
        await dataset_handlers.toast_missing_created_files(
            self.datasets, project_id, workspace_binding.toaster.show_toast
        )
        return props

    def close_chat(self, session_id: str) -> None:
        self.panels.unregister(session_id)
        self.chats.unregister(session_id)
        self.datasets.drop_notes(session_id)
        self.looked.forget(session_id)
