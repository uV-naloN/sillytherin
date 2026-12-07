// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/**
 * An import name that may be installed, and the PyPI package that provides it.
 */
export interface IRecognisedImport {
  module: string;
  distribution: string;
}

/**
 * Import names that may be installed, mapped to their PyPI distribution.
 *
 * Only these names install, so a mistyped or local module never pulls in a
 * package from the index.
 */
export const RECOGNISED: ReadonlyMap<string, string> = new Map<string, string>([
  ['cv2', 'opencv-python'],
  ['sklearn', 'scikit-learn'],
  ['PIL', 'pillow'],
  ['yaml', 'pyyaml'],
  ['bs4', 'beautifulsoup4'],
  ['skimage', 'scikit-image'],
  ['imblearn', 'imbalanced-learn'],
  ['dotenv', 'python-dotenv'],
  ['docx', 'python-docx'],
  ['pptx', 'python-pptx'],
  ['fitz', 'pymupdf'],
  ['dateutil', 'python-dateutil'],
  ['Bio', 'biopython'],
  ['umap', 'umap-learn'],
  ['seaborn', 'seaborn'],
  ['numpy', 'numpy'],
  ['pandas', 'pandas'],
  ['matplotlib', 'matplotlib'],
  ['scipy', 'scipy'],
  ['statsmodels', 'statsmodels'],
  ['plotly', 'plotly'],
  ['bokeh', 'bokeh'],
  ['altair', 'altair'],
  ['sympy', 'sympy'],
  ['networkx', 'networkx'],
  ['requests', 'requests'],
  ['lxml', 'lxml'],
  ['openpyxl', 'openpyxl'],
  ['xlrd', 'xlrd'],
  ['pyarrow', 'pyarrow'],
  ['polars', 'polars'],
  ['duckdb', 'duckdb'],
  ['sqlalchemy', 'sqlalchemy'],
  ['tqdm', 'tqdm'],
  ['ipywidgets', 'ipywidgets'],
  ['nltk', 'nltk'],
  ['spacy', 'spacy'],
  ['gensim', 'gensim'],
  ['torch', 'torch'],
  ['torchvision', 'torchvision'],
  ['tensorflow', 'tensorflow'],
  ['keras', 'keras'],
  ['xgboost', 'xgboost'],
  ['lightgbm', 'lightgbm'],
  ['catboost', 'catboost'],
  ['pymupdf', 'pymupdf'],
  ['pypdf', 'pypdf'],
  ['wordcloud', 'wordcloud'],
  ['folium', 'folium'],
  ['geopandas', 'geopandas'],
  ['shapely', 'shapely'],
  ['pydantic', 'pydantic'],
  ['httpx', 'httpx'],
  ['joblib', 'joblib'],
  ['numba', 'numba'],
  ['dask', 'dask'],
  ['h5py', 'h5py'],
  ['tabulate', 'tabulate'],
  ['transformers', 'transformers'],
  ['openai', 'openai'],
  ['anthropic', 'anthropic'],
  ['shap', 'shap'],
  ['optuna', 'optuna']
]);

/**
 * The installable package for a `ModuleNotFoundError` reply, or `null`.
 *
 * Only an exact top-level name in `RECOGNISED` qualifies; a submodule does not.
 */
export function recognisedImport(error: unknown): IRecognisedImport | null {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('errorName' in error) ||
    !('errorValue' in error) ||
    error.errorName !== 'ModuleNotFoundError' ||
    typeof error.errorValue !== 'string'
  ) {
    return null;
  }
  const match = MISSING_MODULE.exec(error.errorValue);
  const module = match?.[1];
  if (module === undefined) {
    return null;
  }
  const distribution = RECOGNISED.get(module);
  return distribution === undefined ? null : { module, distribution };
}

/** `No module named 'x'` as the whole message: captures a top-level name only. */
const MISSING_MODULE = /^No module named '([A-Za-z_]\w*)'$/;
