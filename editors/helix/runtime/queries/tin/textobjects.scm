(function_declaration body: (_) @function.inside) @function.around
(lambda body: (_) @function.inside) @function.around
(type_declaration) @class.around
(agent_declaration body: (_) @class.inside) @class.around
(parameters (parameter) @parameter.inside)
(arguments (_) @parameter.inside)
[(comment) (doc_comment) (block_comment)] @comment.inside
[(comment) (doc_comment) (block_comment)]+ @comment.around
(test_declaration body: (_) @test.inside) @test.around
