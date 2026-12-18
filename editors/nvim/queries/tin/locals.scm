;; Scopes and definitions for go-to-definition and "highlight this name" in editors that read locals.scm.
[(block) (function_declaration) (lambda) (match_arm) (for_expression) (route) (agent_handler)] @local.scope
(parameter name: (identifier) @local.definition.parameter)
(parameter_list_lambda (identifier) @local.definition.parameter)
(lambda parameters: (identifier) @local.definition.parameter)
(let_statement pattern: (identifier) @local.definition.var)
(for_expression pattern: (identifier) @local.definition.var)
(for_expression index: (identifier) @local.definition.var)
(function_declaration name: (_) @local.definition.function)
(const_declaration name: (_) @local.definition.constant)
(identifier) @local.reference
