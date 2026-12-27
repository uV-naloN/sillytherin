"""Build the app's services and connect the chat, workspace, and transport."""

from __future__ import annotations

import time
import webbrowser
from collections.abc import Awaitable, Callable, Mapping
from contextlib import nullcontext
from dataclasses import dataclass, field
from functools import partial, wraps
from pathlib import Path
from typing import Protocol

import httpx
from langchain_core.messages import BaseMessage
from langchain_core.tools import BaseTool, StructuredTool
from pydantic import BaseModel

from sillytherin_agent import config
from sillytherin_agent.agent.context import this_chat
from sillytherin_agent.agent.ports import ChatState
from sillytherin_agent.agent.tool_kit import with_safe_error_text
from sillytherin_agent.api.app import ServerLifespan
from sillytherin_agent.api.broadcast.chat_list import ChatListRegistry
from sillytherin_agent.api.broadcast.open_chats import ChatRegistry
from sillytherin_agent.api.broadcast.panels import PanelRegistry
from sillytherin_agent.api.chats.sessions import ChatSessions
from sillytherin_agent.api.handlers.panel.actions import PanelActions
from sillytherin_agent.features.app_settings.repository import SqlAppSettings
from sillytherin_agent.features.app_settings.service import AppSettings
from sillytherin_agent.features.chat.rules import MEMORY_ID
from sillytherin_agent.features.chat.service.session_init import (
    HISTORY_KEY,
    PAGE_FILES_KEY,
    PAGE_NOTEBOOK_KEY,
    REMEMBERED_KEY,
    pickers_for,
    switches_for,
)
from sillytherin_agent.features.chat.service.turn import (
    FORGOTTEN_PREFIX,
    REMEMBERED_PREFIX,
    TurnServices,
    memory_messages,
    previous_reply,
    run_turn,
)
from sillytherin_agent.features.chat_history.clients import OpenRouterTitleWriter
from sillytherin_agent.features.chat_history.repository import SqlSavedChats
from sillytherin_agent.features.chat_history.service import ChatHistoryService
from sillytherin_agent.features.datasets.clients.kaggle import KaggleDatasetDownloads
from sillytherin_agent.features.datasets.clients.links import find_pasted_links
from sillytherin_agent.features.datasets.models import DatasetsSettings
from sillytherin_agent.features.datasets.service.created_files import CreatedDatasets
from sillytherin_agent.features.datasets.service.downloads import (
    Announce,
    Approve,
    ApproveFolder,
    DatasetService,
    OpenFolder,
    ResolveClash,
    Send,
)
from sillytherin_agent.features.datasets.tools import delete as dataset_delete
from sillytherin_agent.features.datasets.tools import describe as dataset_describe
from sillytherin_agent.features.datasets.tools import download as dataset_download
from sillytherin_agent.features.datasets.tools import list as dataset_list
from sillytherin_agent.features.datasets.tools import search as dataset_search
from sillytherin_agent.features.datasets.tools.describe import ChatLooks
from sillytherin_agent.features.datasets.tools.protocols import (
    ApproveDelete,
    ConfirmRetry,
    DatasetAccess,
)
from sillytherin_agent.features.kaggle.clients.callback import CallbackListener
from sillytherin_agent.features.kaggle.clients.my_datasets import MyKaggleDatasets
from sillytherin_agent.features.kaggle.models import KaggleAccountStatus
from sillytherin_agent.features.kaggle.repository import TokenFile
from sillytherin_agent.features.kaggle.service import KaggleAccountService
from sillytherin_agent.features.llm_provider.repository import PickFile
from sillytherin_agent.features.llm_provider.service import LlmProviderService
from sillytherin_agent.features.memory.models import ForgottenFact
from sillytherin_agent.features.memory.repository import SqlMemories
from sillytherin_agent.features.memory.rules import (
    allows_secret_forget,
    allows_secret_replacement,
    allows_unasked_save,
    asks_to_forget_everything,
    is_known,
    refuse_secret_forget,
    refuse_secret_replacement,
    refuse_unasked,
    requested_source,
    requests_fact,
)
from sillytherin_agent.features.memory.service import MemoryService
from sillytherin_agent.features.memory.tools import forget, remember
from sillytherin_agent.features.memory.tools.protocols import MemoryAccess
from sillytherin_agent.features.notebook.clients import KernelRegistry
from sillytherin_agent.features.notebook.schemas import NotebookProps
from sillytherin_agent.features.notebook.service import NotebookService, ProjectRunLocks
from sillytherin_agent.features.notebook.service.page_notebook import (
    ApproveOnce,
    OpenNotebooks,
    PageNotebook,
)
from sillytherin_agent.features.notebook.tools import edit as notebook_edit
from sillytherin_agent.features.notebook.tools import read as notebook_read
from sillytherin_agent.features.notebook.tools import run as notebook_run
from sillytherin_agent.features.notebook.tools.protocols import (
    ApproveRun,
    NotebookAccess,
)
from sillytherin_agent.features.notebook.tools.write_guards import (
    RESTART_REPLY,
    NotebookBatchGuard,
    StopOnNotebookRestart,
    notebook_restart_required,
)
from sillytherin_agent.features.projects.service import session_project
from sillytherin_agent.features.provider_keys.repository import SqlProviderKeys
from sillytherin_agent.features.provider_keys.service import ProviderKeyService
from sillytherin_agent.features.web.service import SearchService
from sillytherin_agent.features.web.tools import read_page, web_search
from sillytherin_agent.features.web.tools.protocols import SearchAccess
from sillytherin_agent.features.workspace.service import (
    ApproveHidden,
    PageFiles,
    WorkspaceFiles,
)
from sillytherin_agent.features.workspace.tools import edit_file, open_file
from sillytherin_agent.features.workspace.tools import list as workspace_list
from sillytherin_agent.features.workspace.tools import read as workspace_read
from sillytherin_agent.features.workspace.tools.protocols import WorkspaceAccess
from sillytherin_agent.shared.clock import utc_now
from sillytherin_agent.shared.ui import FeatureToggles

KAGGLE_HTTP_TIMEOUT_SECONDS = 30


# ---- The LLM tool list: which tools the model is offered, bound to the app's services

WEB_TOOLS: tuple[BaseTool, ...] = tuple(
    with_safe_error_text(native_tool)
    for native_tool in (
        web_search.web_search,
        read_page.read_page,
        dataset_search.dataset_search,
    )
)
WORKSPACE_TOOLS: tuple[BaseTool, ...] = tuple(
    with_safe_error_text(native_tool)
    for native_tool in (
        notebook_read.notebook_read,
        notebook_run.notebook_run,
        notebook_edit.notebook_edit,
        dataset_download.dataset_download,
        dataset_list.dataset_list,
        dataset_delete.dataset_delete,
        dataset_describe.dataset_describe,
        workspace_list.workspace_list,
        workspace_read.workspace_read,
        open_file.open_file_read,
        edit_file.open_file_edit,
    )
)
MEMORY_TOOLS: tuple[BaseTool, ...] = (
    with_safe_error_text(remember.remember),
    with_safe_error_text(forget.forget),
)
_STEP_TITLE_FUNCTIONS = (
    web_search.step_title,
    read_page.step_title,
    dataset_search.step_title,
    notebook_read.step_title,
    notebook_run.step_title,
    notebook_edit.step_title,
    dataset_download.step_title,
    dataset_list.step_title,
    dataset_delete.step_title,
    dataset_describe.step_title,
    workspace_list.step_title,
    workspace_read.step_title,
    open_file.step_title,
    edit_file.step_title,
    remember.step_title,
    forget.step_title,
)
_STEP_TITLES = {
    native_tool.name: (native_tool, step_title)
    for native_tool, step_title in zip(
        WEB_TOOLS + WORKSPACE_TOOLS + MEMORY_TOOLS, _STEP_TITLE_FUNCTIONS, strict=True
    )
}


def chosen_tools(
    settings: FeatureToggles,
    *,
    workspace_choices: tuple[BaseTool, ...] = WORKSPACE_TOOLS,
    memory_choices: tuple[BaseTool, ...] = (),
) -> list[BaseTool]:
    memory_tools = memory_choices if settings.get(MEMORY_ID) else ()
    web_tools = WEB_TOOLS if settings.get("web_search") else ()
    workspace_tools = workspace_choices if settings.get("notebook") else ()
    return [*web_tools, *workspace_tools, *memory_tools]


NOTEBOOK_TOOL_NAMES = frozenset({"notebook_read", "notebook_run", "notebook_edit"})
DATASET_TOOL_NAMES = frozenset(
    {"dataset_download", "dataset_list", "dataset_delete", "dataset_describe"}
)
WORKSPACE_FILE_TOOL_NAMES = frozenset(
    {"workspace_list", "workspace_read", "open_file_read", "open_file_edit"}
)


def bind_service(native_tool: BaseTool, keyword: str, service: object) -> BaseTool:
    """The tool with one keyword of its function already filled in with the app's service.

    A real function, not `functools.partial`: LangGraph reads the type hints of the tool function, which a partial lacks.
    """
    original = native_tool.coroutine

    async def bound(*arguments: object, **keywords: object) -> object:
        return await original(*arguments, **{keyword: service}, **keywords)

    return native_tool.model_copy(update={"coroutine": wraps(original)(bound)})


def bind_tools(
    bindings: dict[str, tuple[str, object]],
) -> Callable[[FeatureToggles], list[BaseTool]]:
    """The tool chooser where each named tool has its service filled in: {tool name: (keyword, service)}."""
    workspace_choices = tuple(
        bind_service(native_tool, *bindings[native_tool.name])
        if native_tool.name in bindings
        and isinstance(native_tool, StructuredTool)
        and native_tool.coroutine is not None
        else native_tool
        for native_tool in WORKSPACE_TOOLS
    )
    memory_choices = tuple(
        bind_service(native_tool, *bindings[native_tool.name])
        for native_tool in MEMORY_TOOLS
        if native_tool.name in bindings
    )
    return partial(
        chosen_tools, workspace_choices=workspace_choices, memory_choices=memory_choices
    )


def notebook_bindings(notebook: NotebookAccess) -> dict[str, tuple[str, object]]:
    return {name: ("notebook", notebook) for name in NOTEBOOK_TOOL_NAMES}


def dataset_bindings(datasets: DatasetAccess) -> dict[str, tuple[str, object]]:
    return {name: ("datasets", datasets) for name in DATASET_TOOL_NAMES}


def workspace_bindings(workspace: WorkspaceAccess) -> dict[str, tuple[str, object]]:
    return {name: ("workspace", workspace) for name in WORKSPACE_FILE_TOOL_NAMES}


def memory_bindings(memory: MemoryAccess) -> dict[str, tuple[str, object]]:
    return {native_tool.name: ("memory", memory) for native_tool in MEMORY_TOOLS}


def bind_notebook_tools(
    notebook: NotebookAccess,
) -> Callable[[FeatureToggles], list[BaseTool]]:
    return bind_tools(notebook_bindings(notebook))


class ChatNotebook:
    """The notebook the tools are bound to: the one open in JupyterLab when this chat asked for it, else the app's own."""

    def __init__(self, default: NotebookAccess) -> None:
        self._default = default

    def _target(self) -> NotebookAccess:
        try:
            return this_chat().state.get(PAGE_NOTEBOOK_KEY) or self._default  # type: ignore[return-value]
        except LookupError:  # outside a chat turn (tests and background jobs)
            return self._default

    async def read_for_model(self, project_id: str) -> str:
        return await self._target().read_for_model(project_id)

    async def run_for_model(self, project_id: str, code: str):
        return await self._target().run_for_model(project_id, code)

    async def edit_failed_cell_for_model(
        self, project_id: str, cell_id: str, source: str, version: int
    ):
        return await self._target().edit_failed_cell_for_model(
            project_id, cell_id, source, version
        )


def bind_workspace_tools(
    *,
    notebook: NotebookAccess,
    datasets: DatasetAccess,
    workspace: WorkspaceAccess | None = None,
    memory: MemoryAccess | None = None,
) -> Callable[[FeatureToggles], list[BaseTool]]:
    """The tool chooser with the notebook, dataset, workspace and memory services bound into their tools."""
    return bind_tools(
        {
            **notebook_bindings(notebook),
            **dataset_bindings(datasets),
            **(memory_bindings(memory) if memory is not None else {}),
            **(workspace_bindings(workspace) if workspace is not None else {}),
        }
    )


def native_tool_step_title(tool_name: str, arguments: dict) -> str:
    entry = _STEP_TITLES.get(tool_name)
    if entry is None:
        return "Unavailable tool"
    native_tool, step_title = entry
    model_arguments = {
        name: value for name, value in arguments.items() if name != "runtime"
    }
    schema = (
        native_tool.tool_call_schema
    )  # what the model may send; the runtime is filled in by the agent
    try:
        if isinstance(schema, type) and issubclass(schema, BaseModel):
            if set(model_arguments) - set(schema.model_fields):
                raise ValueError(
                    "unknown tool arguments"
                )  # rejected by the tool, so not shown in the title
            schema.model_validate(model_arguments)
        return step_title(model_arguments)
    except ValueError:
        return step_title({})


# ---- One chat turn: the context its tools read, and the services the turn gets


def ignore_remembered(_text: str) -> None:
    """The default: nobody is told which fact was saved."""


def ignore_forgotten(_fact: ForgottenFact) -> None:
    """The default: nobody is told which fact was removed."""


@dataclass(frozen=True)
class TurnToolContext:
    """What a tool gets from the running message, through LangChain's runtime context; never shown to the model."""

    notebook: NotebookAccess
    datasets: DatasetAccess
    project_id: str  # the chat's project; the model can never choose it
    session_id: str  # keys this chat's looks and downloads
    pasted_links: frozenset[
        str
    ]  # links the user really pasted; only these may be downloaded
    approve_run: ApproveRun
    approve_download: Approve
    approve_folder: ApproveFolder
    resolve_clash: ResolveClash
    confirm_retry: ConfirmRetry
    approve_delete: ApproveDelete
    looked: ChatLooks  # undescribed datasets the assistant looked at in this chat
    search: (
        SearchAccess  # web_search asks this; it knows the chosen provider and its key
    )
    workspace: WorkspaceAccess | None = (
        None  # lists the open folder; None only in tests that need no listing
    )
    users_notebook: bool = False  # the notebook is the user's own (JupyterLab)
    notebooks: OpenNotebooks | None = None  # which open notebook this reply works in
    page_files: PageFiles | None = (
        None  # the file in front in JupyterLab; None in the app's own page
    )
    approve_hidden: ApproveHidden = open_file.ask_approval
    approve_edit: ApproveHidden = edit_file.ask_approval
    requested: Callable[[str], bool] = field(
        default_factory=lambda: partial(requests_fact, "", prior_user_messages=()),
        repr=False,
    )
    source_for: Callable[[str], str] = field(
        default_factory=lambda: partial(requested_source, "", prior_user_messages=()),
        repr=False,
    )
    may_save_unasked: Callable[[str, str], bool] = refuse_unasked
    note_remembered: Callable[[str], None] = (
        ignore_remembered  # told each fact the memory tool saved
    )
    may_replace_secret: Callable[[str, str], bool] = refuse_secret_replacement
    may_forget_secret: Callable[[str], bool] = refuse_secret_forget
    forget_everything: bool = False  # the user asked to clear the whole memory
    note_forgotten: Callable[[ForgottenFact], None] = (
        ignore_forgotten  # told each fact the memory tool removed
    )


class TurnDatasets(DatasetAccess, Protocol):
    def take_notes(self, session_id: str) -> str | None: ...


def open_notebooks(
    page_notebook: PageNotebook | None,
    page_files: PageFiles | None,
    workspace: WorkspaceAccess | None,
    project_id: str,
) -> OpenNotebooks | None:
    """The notebooks of one reply, found and checked by the workspace; None without a workspace."""
    if workspace is None:
        return None

    async def locate(path: str, approve: ApproveOnce) -> str:
        return await workspace.locate_notebook(project_id, page_files, approve, path)

    async def in_front() -> str:
        tab = await page_files.focused() if page_files is not None else None
        return tab.path if tab is not None and tab.state == "notebook" else ""

    return OpenNotebooks(
        page_notebook,
        locate,
        open_file.ask_approval,
        in_front,
        partial(workspace.is_secret, project_id),
    )


def build_tool_context_factory(
    *,
    notebook: NotebookAccess,
    datasets: DatasetAccess,
    project_for: Callable[[ChatState], str],
    looked: ChatLooks,
    search: SearchAccess,
    workspace: WorkspaceAccess | None = None,
) -> Callable[[ChatState], TurnToolContext]:
    def tool_context_for(chat: ChatState) -> TurnToolContext:
        page_notebook = chat.get(PAGE_NOTEBOOK_KEY)
        page_files = chat.get(PAGE_FILES_KEY)
        project_id = project_for(chat)
        queued = chat.get(REMEMBERED_KEY)
        lines = queued if isinstance(queued, list) else []
        forgotten: list[str] = []  # kept for this reply only
        messages = memory_messages(chat)
        current = messages[-1] if messages else ""
        prior = messages[:-1]

        def note_forgotten(fact: ForgottenFact) -> None:
            forgotten.append(fact.text)
            lines.append(FORGOTTEN_PREFIX + fact.notice)

        return TurnToolContext(
            notebook=page_notebook or notebook,
            datasets=datasets,
            project_id=project_id,
            session_id=chat.session_id,
            pasted_links=find_pasted_links(chat.get(HISTORY_KEY) or []),
            approve_run=notebook_run.ask_approval,
            users_notebook=page_notebook is not None,
            notebooks=open_notebooks(page_notebook, page_files, workspace, project_id),
            approve_download=dataset_download.ask_approval,
            approve_folder=dataset_download.ask_new_folder,
            resolve_clash=dataset_download.ask_clash,
            confirm_retry=dataset_download.ask_retry,
            approve_delete=dataset_delete.ask_approval,
            looked=looked,
            search=search,
            workspace=workspace,
            page_files=page_files,
            approve_hidden=open_file.ask_approval,
            approve_edit=edit_file.ask_approval,
            requested=partial(requests_fact, current, prior_user_messages=prior),
            source_for=partial(requested_source, current, prior_user_messages=prior),
            may_save_unasked=lambda fact, source: (
                not is_known(fact, forgotten)
                and allows_unasked_save(
                    fact,
                    source,
                    user_text=current,
                    prior_user_messages=prior,
                    previous_reply=previous_reply(chat),
                )
            ),
            note_remembered=lambda fact: lines.append(REMEMBERED_PREFIX + fact),
            may_replace_secret=partial(
                allows_secret_replacement,
                user_text=current,
                prior_user_messages=prior,
            ),
            may_forget_secret=partial(allows_secret_forget, user_text=current),
            forget_everything=asks_to_forget_everything(current),
            note_forgotten=note_forgotten,
        )

    return tool_context_for


def restart_reply_when_required(added: list[BaseMessage]) -> str | None:
    return RESTART_REPLY if notebook_restart_required(added) else None


def build_turn_services(
    *,
    notebook: NotebookAccess,
    datasets: TurnDatasets,
    project_for: Callable[[ChatState], str],
    kaggle_status: Callable[[], KaggleAccountStatus],
    looked: ChatLooks,
    openrouter_key: Callable[[], str | None],
    search: SearchAccess,
    llm: LlmProviderService | None = None,
    select_tools: Callable[[FeatureToggles], list[BaseTool]] | None = None,
    workspace: WorkspaceAccess | None = None,
    memory: MemoryAccess | None = None,
) -> TurnServices:
    """The turn's services; `select_tools` is only replaced by tests that swap in their own tool functions."""
    return TurnServices(
        memory_note=lambda chat: (
            memory.note_for(project_for(chat)) if memory is not None else None
        ),
        take_notes=lambda session_id: datasets.take_notes(session_id),
        kaggle_status=kaggle_status,
        select_tools=select_tools
        or bind_workspace_tools(
            notebook=ChatNotebook(notebook),
            datasets=datasets,
            workspace=workspace,
            memory=memory,
        ),
        tool_context_for=build_tool_context_factory(
            notebook=notebook,
            datasets=datasets,
            project_for=project_for,
            looked=looked,
            search=search,
            workspace=workspace,
        ),
        tool_context_type=TurnToolContext,
        openrouter_key=openrouter_key,
        llm=llm,
        project_for=project_for,
        step_title_for=native_tool_step_title,
        agent_middleware=(NotebookBatchGuard(), StopOnNotebookRestart()),
        reply_override=restart_reply_when_required,
    )


class KernelFactory(Protocol):
    def __call__(
        self,
        *,
        root: Path,
        before_start: Callable[[str], Awaitable[Path]],
    ) -> KernelRegistry: ...


@dataclass(frozen=True)
class WorkspaceRuntime:
    kernels: KernelRegistry
    notebook: NotebookService
    datasets: DatasetService
    panels: PanelRegistry


@dataclass(frozen=True)
class AppContainer:
    workspace: WorkspaceRuntime
    sessions: ChatSessions
    additional_lifespan: ServerLifespan = nullcontext


def build_workspace_runtime(
    root: Path,
    settings: DatasetsSettings,
    send: Send,
    *,
    build_kernels: KernelFactory = KernelRegistry,
    open_folder: OpenFolder | None = None,
    announce: Announce | None = None,
) -> WorkspaceRuntime:
    panels = PanelRegistry()
    run_locks = ProjectRunLocks()
    created = CreatedDatasets(root, run_lock=run_locks.for_project)

    async def read_panel_props(project_id: str) -> NotebookProps:
        # A dataset update requests a fresh panel snapshot after both services have been built.
        return await notebook.props(project_id)

    datasets = DatasetService(
        settings=settings,
        root=root,
        props=read_panel_props,
        notify=panels.push,
        send=send,
        created=created,
        open_folder=open_folder,
        announce=announce,
    )
    kernels = build_kernels(root=root, before_start=datasets.sync_view)
    notebook = NotebookService(
        kernels,
        root=root,
        notify=panels.push,
        datasets=datasets.panel_state,
        after_run=datasets.sync_created,
        run_locks=run_locks,
    )
    return WorkspaceRuntime(kernels, notebook, datasets, panels)


def kaggle_http_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        timeout=KAGGLE_HTTP_TIMEOUT_SECONDS, headers={"User-Agent": "SillyTherin"}
    )


def build_app_container(
    environment: Mapping[str, str], workspace_dir: Path | None = None
) -> AppContainer:
    app_config = config.settings()
    provider_keys = ProviderKeyService(
        SqlProviderKeys(app_config.workspaces_dir, utc_now)
    )
    provider_keys.import_env_key_once(
        app_config.openrouter_api_key
    )  # once ever: a removed key never comes back from .env
    llm_provider = LlmProviderService(
        provider_keys, lambda: app_config.providers, PickFile(app_config.picks_file)
    )
    chats = ChatRegistry(
        partial(switches_for, llm=llm_provider), partial(pickers_for, llm=llm_provider)
    )
    workspace_files = WorkspaceFiles(
        app_config.workspaces_dir,
        workspace_dir,
        app_config.workspace_read_max_bytes,
        app_config.workspace_scan_max_bytes,
    )
    workspace = build_workspace_runtime(
        app_config.workspaces_dir,
        DatasetsSettings(
            min_free_disk_mb=app_config.datasets_min_free_disk_mb,
            ask_above_mb=app_config.datasets_ask_above_mb,
            max_files=app_config.datasets_max_files,
            parallel_downloads=app_config.datasets_parallel_downloads,
            stall_timeout_seconds=app_config.datasets_stall_timeout_seconds,
        ),
        chats.send,
        open_folder=workspace_files.root_for,
        announce=chats.announce,
    )
    kaggle_account = KaggleAccountService(
        token_file=TokenFile(app_config.kaggle_token_file),
        http_factory=kaggle_http_client,
        listener_factory=CallbackListener,
        signin_timeout_seconds=app_config.kaggle_signin_timeout_seconds,
        now=time.monotonic,
        on_change=chats.refresh_settings,
    )
    search = SearchService(
        AppSettings(SqlAppSettings(app_config.workspaces_dir)),
        provider_keys,
        lambda: app_config.search_max_results,
        timeout_seconds=app_config.search_timeout_seconds,
    )
    memory = MemoryService(
        SqlMemories(app_config.workspaces_dir, utc_now),
        lambda project_id: workspace_files.root_for(project_id).path,
        provider_keys.contains_saved_key,
    )
    looked = ChatLooks()
    panel_actions = PanelActions(
        workspace.notebook,
        workspace.datasets,
        workspace.panels,
        chats,
        looked,
        kaggle_account,
        MyKaggleDatasets(kaggle_account, kaggle_http_client),
        KaggleDatasetDownloads(kaggle_account, kaggle_http_client),
        webbrowser.open,
        provider_keys,
        search,
        llm_provider,
    )
    turn_services = build_turn_services(
        notebook=workspace.notebook,
        datasets=workspace.datasets,
        project_for=partial(session_project, root=workspace.notebook.root),
        kaggle_status=kaggle_account.status,
        looked=looked,
        openrouter_key=partial(provider_keys.key_for, "openrouter"),
        search=search,
        llm=llm_provider,
        workspace=workspace_files,
        memory=memory,
    )
    run_reply = partial(run_turn, services=turn_services)
    saved_chats = SqlSavedChats(app_config.workspaces_dir, utc_now)
    chat_lists = ChatListRegistry()
    title_writer = OpenRouterTitleWriter(
        partial(provider_keys.key_for, "openrouter"), llm_provider.connection_for
    )

    if environment.get("SILLYTHERIN_LANGFUSE_ENABLED") == "true":
        from sillytherin_observability.langfuse import configure_observability

        observability = configure_observability(environment, run_reply)
        if observability is not None:
            sessions = ChatSessions(
                panel_actions,
                observability.run_reply,
                answer_wait=observability.answer_wait,
                chat_history=ChatHistoryService(saved_chats, title_writer),
                chat_lists=chat_lists,
            )
            return AppContainer(workspace, sessions, observability.lifespan)
    return AppContainer(
        workspace,
        ChatSessions(
            panel_actions,
            run_reply,
            chat_history=ChatHistoryService(saved_chats, title_writer),
            chat_lists=chat_lists,
        ),
    )
