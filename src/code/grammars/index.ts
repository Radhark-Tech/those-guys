// Grammars VS Code doesn't ship, registered as a tiny extension (fetched only when a file of that language opens).
// terraform/hcl.tmGrammar.json: github.com/hashicorp/syntax, MPL-2.0 (HASHICORP-LICENSE), unmodified.
// toml.tmLanguage.json: github.com/tamasfe/taplo (editors/vscode), MIT (TAPLO-LICENSE.md), unmodified.
import terraform from './terraform.tmGrammar.json?url'
import hcl from './hcl.tmGrammar.json?url'
import toml from './toml.tmLanguage.json?url'

const brackets = [['{', '}'], ['[', ']'], ['(', ')']]
const pairs = [...brackets.map(([open, close]) => ({ open, close })), { open: '"', close: '"', notIn: ['string'] }]
const conf = (comments: object) => JSON.stringify({ comments, brackets, autoClosingPairs: pairs, surroundingPairs: [...brackets, ['"', '"']] })

export const GRAMMARS_EXTENSION = {
  config: {
    name: 'those-guys-grammars',
    publisher: 'those-guys',
    version: '1.0.0',
    engines: { vscode: '*' },
    contributes: {
      languages: [
        { id: 'terraform', aliases: ['Terraform', 'tf'], extensions: ['.tf'], configuration: './hcl.json' },
        { id: 'terraform-vars', aliases: ['Terraform Variables', 'tfvars'], extensions: ['.tfvars'], configuration: './hcl.json' },
        { id: 'hcl', aliases: ['HCL'], extensions: ['.hcl', '.nomad'], configuration: './hcl.json' },
        { id: 'terragrunt', aliases: ['Terragrunt'], filenames: ['terragrunt.hcl', 'terragrunt.stack.hcl', 'root.hcl'], configuration: './hcl.json' },
        { id: 'toml', aliases: ['TOML'], extensions: ['.toml'], filenames: ['Cargo.lock', 'uv.lock', 'poetry.lock', 'Pipfile'], configuration: './toml.json' },
        { id: 'dockerfile', filenamePatterns: ['Dockerfile.*', '*.Dockerfile', 'Containerfile.*', 'Dockerfile-*'] }, // variants the docker extension misses
      ],
      grammars: [
        { language: 'terraform', scopeName: 'source.hcl.terraform', path: './terraform.json' },
        { language: 'terraform-vars', scopeName: 'source.hcl.terraform', path: './terraform.json' },
        { language: 'hcl', scopeName: 'source.hcl', path: './hcl-grammar.json' },
        { language: 'terragrunt', scopeName: 'source.hcl', path: './hcl-grammar.json' },
        { language: 'toml', scopeName: 'source.toml', path: './toml-grammar.json' },
      ],
    },
  },
  filesOrContents: new Map<string, string | URL>([
    ['/terraform.json', new URL(terraform, location.href)],
    ['/hcl-grammar.json', new URL(hcl, location.href)],
    ['/toml-grammar.json', new URL(toml, location.href)],
    ['/hcl.json', conf({ lineComment: '#', blockComment: ['/*', '*/'] })],
    ['/toml.json', conf({ lineComment: '#' })],
  ]),
}
