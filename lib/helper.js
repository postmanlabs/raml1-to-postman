const _ = require('lodash'),
  { QueryParam } = require('postman-collection/lib/collection/query-param'),
  { Header } = require('postman-collection/lib/collection/header'),
  { ItemGroup } = require('postman-collection/lib/collection/item-group'),
  { Item } = require('postman-collection/lib/collection/item'),
  { FormParam } = require('postman-collection/lib/collection/form-param'),
  { RequestAuth } = require('postman-collection/lib/collection/request-auth'),
  { Request } = require('postman-collection/lib/collection/request.js'),
  { Response } = require('postman-collection/lib/collection/response'),
  { RequestBody } = require('postman-collection/lib/collection/request-body'),
  { Url } = require('postman-collection/lib/collection/url'),
  { Variable } = require('postman-collection/lib/collection/variable'),
  schemaFaker = require('../assets/json-schema-faker.js'),
  resolver = require('./resolver.js'),
  Node = require('./trie.js').Node,
  INDENT_COUNT = 2,
  URLENCODED = 'application/x-www-form-urlencoded',
  APP_JSON = 'application/json',
  APP_JS = 'application/javascript',
  TEXT_XML = 'text/xml',
  TEXT_PLAIN = 'text/plain',
  TEXT_HTML = 'text/html',
  FORM_DATA = 'multipart/form-data',
  PREVIEW_LANGUAGE = {
    JSON: 'json',
    XML: 'xml',
    TEXT: 'text',
    HTML: 'html',
    JS: 'javascript'
  },
  schemaFakerOptions = {
    requiredOnly: false,
    optionalsProbability: 1.0, // always add optional fields
    minLength: 4, // for faked strings
    maxLength: 4,
    minItems: 1, // for arrays
    maxItems: 2,
    useDefaultValue: true,
    ignoreMissingRefs: true
  },
  METHODS = [
    'get',
    'patch',
    'put',
    'post',
    'delete',
    'options',
    'head'
  ];

var authTypeMap = {
    'Basic Authentication': 'basic',
    'OAuth 1.0': 'oauth1',
    'OAuth 2.0': 'oauth2',
    'Digest Authentication': 'digest'
  },
  ramlDefaultDataTypes = [
    'any',
    'object',
    'array',
    'string',
    'number', 'integer',
    'boolean',
    'date-only', 'time-only', 'datetime-only', 'datetime',
    'file',
    'nil'
  ],
  helper;

/**
 *
 * Safe wrapper for schemaFaker that resolves references and
 * removes things that might make schemaFaker crash
 * @param {*} oldSchema the schema to fake
 * @param {*} types list of predefined components (with schemas)
 * @param {String} resolveTo - resolve type to schema or example.
 * @param {Boolean} isBody - whether the schema is of a body, which gets sample values instead of `<type>` labels
 *
 * @returns {object} fakedObject
 */
function safeSchemaFaker(oldSchema, types, resolveTo, isBody) {
  var schema = resolver.resolveTypes(oldSchema, types);

  isBody && (schema = resolver.useSampleValues(schema));

  // set resolving of type to exaple or schema
  if (resolveTo === 'example') {
    schemaFakerOptions.useExamplesValue = true;
  }
  else if (resolveTo === 'schema') {
    schemaFakerOptions.useExamplesValue = false;
  }
  schemaFaker.option(schemaFakerOptions);

  try {
    return schemaFaker(schema);
  }
  catch (e) {
    console.warn(
      'Error faking a schema. Not faking this schema. Schema:', schema,
      'Error', e
    );

    return null;
  }
}

/**
 * Postman Collection v2.1 only allows strings for param, header and variable values, and Sync's importer
 * rejects anything else (YAML gives us numbers/booleans for e.g. `default: 1`)
 *
 * @param {*} value - parameter value as parsed from RAML or faked from its schema
 * @returns {String} value as a string
 */
function toParamValue(value) {
  if (_.isNil(value)) {
    return '';
  }
  if (_.isString(value)) {
    return value;
  }

  return _.isObject(value) ? JSON.stringify(value) : String(value);
}

/**
 * Unlike an `||` chain, keeps legitimate falsy values such as `default: 0` or `default: false`
 *
 * @param {...*} values - candidate values in order of preference
 * @returns {*} first value that is not null/undefined
 */
function firstDefined(...values) {
  return _.find(values, (value) => {
    return !_.isNil(value);
  });
}

/**
*
* Used to add the raml traits to raml method json
*
* @param {Object} method - raml method in json format
* @param {Object} traits - raml triats map
*
* @returns {Object} method - raml method with added traits
*/
function addTraitsToMethod(method, traits) {
  let modified_method = method,
    property;

  method.is.forEach(function(trait) {
    for (property in traits[trait]) {
      if (property !== 'name') {
        if (modified_method[property] && typeof modified_method[property] === 'object') {
          Object.assign(modified_method[property], traits[trait][property]);
        }
        else {
          modified_method[property] = traits[trait][property];
        }
      }
    }
  });

  return modified_method;
}

/**
 * Builds the URL of a trie node from its parent's URL and collects the path variables seen so far
 *
 * @param {Object} baseUrl - postman variable holding the parent node's url
 * @param {Object} resource - trie node
 * @param {Object} globalParameters - Object with parameters given at root level of raml spec
 * @param {Array} pathVariables - path variables of the parent nodes
 * @returns {Object} url - url of this node, baseUrl - variable to pass to child nodes,
 * pathVariables - path variables of this node and its parents
 */
function resolveNodeUrl(baseUrl, resource, globalParameters, pathVariables) {
  var url,
    // used to store url after path variables of url is resolved
    convertedBaseUrl = _.cloneDeepWith(baseUrl),
    // A top-level `/pets/{id}` has relativeUri `/pets/{id}` but sits under the `pets` node, so build the
    // URL from this node's own segment or `pets` is added twice
    convertedUrlAndVars = helper.addParametersToUrl(
      _.isString(resource.segment) ? resource.segment : _.get(resource, 'resourceInfo.relativeUri', ''),
      _.get(resource, 'resourceInfo.uriParameters', []),
      globalParameters.types
    );

  url = baseUrl.value + convertedUrlAndVars.url;

  // A top-level `/a/{x}/b` declares `x` on the `b` node, but `{x}` is in an ancestor's segment.
  // `[^{]` keeps `{{baseUrl}}` untouched.
  _.forEach(_.get(resource, 'resourceInfo.uriParameters', {}), (param, key) => {
    url = url.replace(new RegExp('([^{])\\{' + _.escapeRegExp(key) + '\\}'), '$1:' + key);
  });
  // replace current url with resolved path variable one
  convertedBaseUrl.value = url;

  return {
    url: url,
    baseUrl: convertedBaseUrl,
    pathVariables: _.concat(pathVariables, convertedUrlAndVars.variables)
  };
}

/**
 * Adds resource traits to it's child methods and resources
 *
 * @param {Object} resource - trie node
 * @returns {void}
 */
function propagateResourceTraits(resource) {
  if (!_.has(resource, 'resourceInfo.is')) {
    return;
  }

  _.forEach(resource.requests, (request) => {
    request.method.is = _.concat(
      _.isArray(request.method.is) ? request.method.is : [],
      _.get(resource, 'resourceInfo.is', [])
    );
  });

  _.forEach(resource.children, (child) => {
    child.resourceInfo.is = _.concat(
      _.isArray(child.resourceInfo.is) ? child.resourceInfo.is : [],
      _.get(resource, 'resourceInfo.is', [])
    );
  });
}

/**
 * @param {Object} resource - trie node
 * @returns {String} folder name, the resource's own displayName when it sets one
 */
function getFolderName(resource) {
  var displayName = _.get(resource, 'resourceInfo.displayName', resource.name);

  return displayName === _.get(resource, 'resourceInfo.relativeUri', '') ? resource.name : displayName;
}

helper = {


  /**
  *
  * Used to set name, description and version(info parameters) of a postman sdk collection object
  *
  * @param {Object} info - Object containing the info parameters
  * @param {Object} coll - postman sdk collection object
  *
  * @returns {Object} collection - postman sdk collection object
  */
  setCollectionInfo: function(info, coll) {
    let collection = coll;

    collection.name = info.title;
    collection.version = info.version;
    collection.description = helper.convertDescription(info.description, info.documentation);

    return collection;
  },

  /**
   * RAML 1.0 supports documentation of schema which supports Markdown.
   * This function converts it into postman description with some Markdown Formatting.
   * https://github.com/raml-org/raml-spec/blob/master/versions/raml-10/raml-10.md#user-documentation
   *
   * @param {String} ramlDescription - Description of an schema
   * @param {Array} ramlDocumentation - Documentation of schema
   *
   * @returns {String} - Postman collection description.
   */
  convertDescription: function(ramlDescription, ramlDocumentation) {
    let description;

    if (ramlDocumentation) {
      description = '# Description\n\n' + ramlDescription + '\n\n';
      description += '# Documentation\n\n';

      // Handle converted description for invalid documentation
      if (_.isArray(ramlDocumentation)) {
        _.forEach(ramlDocumentation, (value) => {
          if (value.title && value.content) {
            description += `## ${value.title}\n\n${value.content}\n\n`;
          }
          else {
            description += 'Invalid Documentaion key-value pair\n';
          }
        });
      }
      else {
        description += _.toString(ramlDocumentation);
      }
    }
    else {
      description = ramlDescription;
    }

    return description;
  },

  /**
  *
  * Used to convert a raml json header into postman sdk header object
  *
  * @param {Object} header - raml header in json format
  * @param {Object} types - raml types map
  * @param {String} resolveTo - resolve type to schema or example.
  *
  * @returns {Object} convertedHeader - postman sdk header object
  */
  convertHeader: function(header, types, resolveTo) {
    let convertedHeader = new Header(),
      fakedHeader = safeSchemaFaker(header, types, resolveTo),
      headerType;

    convertedHeader.key = header.name;
    if (header.required !== true) {
      convertedHeader.disabled = true;
    }
    header.description && (convertedHeader.description = header.description);

    // use example or schema of type (if header has type)
    if (!ramlDefaultDataTypes[header.type[0]] && types[header.type[0]]) {
      headerType = types[header.type[0]];
    }
    if (resolveTo === 'example') {
      convertedHeader.value = firstDefined(
        header.default,
        header.example,
        _.get(headerType, 'default'),
        _.get(headerType, 'example'),
        fakedHeader
      );
    }
    else {
      convertedHeader.value = fakedHeader;
    }
    convertedHeader.value = toParamValue(convertedHeader.value);

    return convertedHeader;
  },

  /**
  *
  * Used to get body Schema with proper examples in format specified by postman v2 collection schema
  *
  * @param {Object} body - raml body in json format
  * @param {Object} types - raml types map
  * @param {String} resolveTo - resolve type to schema or example.
  *
  * @returns {Object} schema - postman body schema
  */
  getBodySchema: function (body, types, resolveTo) {
    let schema = {};

    if (resolveTo === 'schema') {
      schema = safeSchemaFaker(body, types, resolveTo, true);
    }
    else if (resolveTo === 'example') {
      if (body.example) {
        schema = body.example;
      }
      else if (body.examples) {
        for (var first in body.examples) {
          if (Object.prototype.hasOwnProperty.call(body.examples, first)) {
            schema = body.examples[first].structuredValue;
            break;
          }
        }
      }
      else {
        schema = safeSchemaFaker(body, types, resolveTo, true);
      }
    }

    return schema;
  },

  /**
   * converts RAML method body to an item requestBody (to a Postman request body)
   * @param {*} ramlBody - RAML method body
   * @param {Object} types - RAML types map
   * @param {Object} options - Options to customize generated postman collection
   *
   * @returns {Object} - Postman requestBody and Content-Type Header
   */
  convertToPmBody: function(ramlBody, types, options) {
    var bodyData,
      param,
      paramArray = [],
      updateOptions = {},
      reqBody = new RequestBody(),
      contentHeader,
      rDataMode,
      cType;

    // to handle cases of malformed request body, where ramlBody is null
    if (!ramlBody) {
      return {
        body: reqBody,
        contentHeader: null
      };
    }

    // handling for the urlencoded media type
    if (ramlBody.hasOwnProperty(URLENCODED)) {
      rDataMode = 'urlencoded';
      bodyData = this.getBodySchema(ramlBody[URLENCODED], types, options.requestParametersResolution);

      // create query parameters and add it to the request body object
      _.forOwn(bodyData, (value, key) => {
        param = new QueryParam({
          key: key,
          value: toParamValue(value)
        });
        paramArray.push(param);
      });

      updateOptions = {
        mode: rDataMode,
        urlencoded: paramArray
      };

      // add a content type header for each media type for the request body
      contentHeader = new Header({
        key: 'Content-Type',
        value: URLENCODED
      });

      // update the request body with the options
      reqBody.update(updateOptions);
    }
    else if (ramlBody.hasOwnProperty(FORM_DATA)) {
      rDataMode = 'formdata';
      bodyData = this.getBodySchema(ramlBody[FORM_DATA], types, options.requestParametersResolution);

      // create the form parameters and add it to the request body object
      _.forOwn(bodyData, (value, key) => {
        param = new FormParam({
          key: key,
          value: toParamValue(value)
        });
        paramArray.push(param);
      });

      updateOptions = {
        mode: rDataMode,
        formdata: paramArray
      };
      // add a content type header for the pertaining media type
      contentHeader = new Header({
        key: 'Content-Type',
        value: FORM_DATA
      });
      // update the request body
      reqBody.update(updateOptions);
    }
    else {
      rDataMode = 'raw';
      let bodyType,
        previewLanguage = PREVIEW_LANGUAGE.TEXT;

      // checking for all possible raw types and display options of pm body
      if (ramlBody.hasOwnProperty(APP_JSON)) {
        bodyType = APP_JSON;
        previewLanguage = PREVIEW_LANGUAGE.JSON;
      }
      else if (ramlBody.hasOwnProperty(TEXT_XML)) {
        bodyType = TEXT_XML;
        previewLanguage = PREVIEW_LANGUAGE.XML;
      }
      else if (ramlBody.hasOwnProperty(APP_JS)) {
        bodyType = APP_JS;
        previewLanguage = PREVIEW_LANGUAGE.JS;
      }
      else if (ramlBody.hasOwnProperty(TEXT_HTML)) {
        bodyType = TEXT_HTML;
        previewLanguage = PREVIEW_LANGUAGE.HTML;
      }
      else if (ramlBody.hasOwnProperty(TEXT_PLAIN)) {
        bodyType = TEXT_PLAIN;
      }
      else {
        // take the first property it has
        // types like image/png etc
        for (cType in ramlBody) {
          if (ramlBody.hasOwnProperty(cType)) {
            bodyType = cType;
            break;
          }
        }
      }

      bodyData = this.getBodySchema(ramlBody[bodyType], types, options.requestParametersResolution);

      updateOptions = {
        mode: rDataMode,
        raw: bodyType === APP_JSON ? JSON.stringify(bodyData, null, INDENT_COUNT) : bodyData,
        options: {
          raw: {
            language: previewLanguage
          }
        }
      };

      contentHeader = new Header({
        key: 'Content-Type',
        value: bodyType
      });

      reqBody.update(updateOptions);
    }

    return {
      body: reqBody,
      contentHeader: contentHeader
    };
  },

  /**
  *
  * Used to convert a raml response json into postman sdk response object
  *
  * @param {Object} responses - raml responses in json format
  * @param {Object} originalRequest - PM request object
  * @param {Object} types - raml types map
  * @param {Object} options - Options to customize generated postman collection
  *
  * @returns {Object} convertedResponse - postman sdk response object
  */
  convertResponse: function(responses, originalRequest, types, options) {
    let allResponses = [],
      convertedResponses = [];

    if (!responses) {
      return null;
    }

    // Add all response object to allResponse
    // as there can be multiple reponse for same status code, and raml-1-parser returns array in such case
    _.forEach(responses, (response) => {
      allResponses = _.concat(allResponses, response);
    });

    _.forEach(allResponses, (res) => {
      let responseBody = null,
        responseHeaders = [],
        responseBodyType,
        contentHeader,
        convertedResponse,
        previewLanguage = 'text';

      _.forEach(res.headers, (header) => {
        responseHeaders.push(helper.convertHeader(header, types, options.exampleParametersResolution));
      });

      responseBodyType = Object.keys(_.get(res, 'body', {}))[0];

      if (responseBodyType) {
        responseBody = this.getBodySchema(res.body[responseBodyType], types, options.exampleParametersResolution);
        contentHeader = { key: 'Content-Type', value: responseBodyType };

        // postman collection expects null or string as valid response body, while request body to be object
        if (_.isEmpty(responseBody)) {
          responseBody = null;
        }

        // set preview language (used in PM response body)
        if (responseBodyType === APP_JSON) {
          previewLanguage = PREVIEW_LANGUAGE.JSON;
          responseBody = JSON.stringify(responseBody, null, INDENT_COUNT);
        }
        else if (responseBodyType === TEXT_XML) { previewLanguage = PREVIEW_LANGUAGE.XML; }
        else if (responseBodyType === TEXT_HTML) { previewLanguage = PREVIEW_LANGUAGE.HTML; }
        else {
          previewLanguage = PREVIEW_LANGUAGE.TEXT;
          contentHeader = { key: 'Content-Type', value: TEXT_PLAIN };
        }
        responseHeaders.push(contentHeader);
      }

      convertedResponse = new Response({
        name: res.name || res.code,
        code: res.code ? Number(res.code) : 500,
        header: responseHeaders,
        body: responseBody
      });

      // set original request separately (as constructor converts description from string to object)
      convertedResponse.originalRequest = originalRequest;
      // set preview language according to response
      convertedResponse._postman_previewlanguage = previewLanguage;
      convertedResponses.push(convertedResponse);
    });

    return convertedResponses;
  },

  /**
  *
  * Used to get url query string constructed from raml query parameters
  *
  * @param {Object} queryParameters - query parameters extracted from raml
  * @param {Object} types - raml types map
  * @param {String} resolveTo - resolve type to schema or example.
  *
  * @returns {Array} array of pm queryparam objects
  */
  constructQueryStringFromQueryParams: function(queryParameters, types, resolveTo) {
    let queryParams = [],
      tempQueryParam,
      fakedSchema;

    _.forEach(queryParameters, (param, key) => {
      if (!_.isNil(param.default) || !_.isNil(param.example)) {
        tempQueryParam = {
          key: key,
          value: toParamValue(firstDefined(param.default, param.example))
        };
      }
      else {
        fakedSchema = safeSchemaFaker(param, types, resolveTo);
        tempQueryParam = {
          key: key,
          value: toParamValue(fakedSchema)
        };
      }
      if (param.description) {
        tempQueryParam.description = param.description;
      }
      queryParams.push(tempQueryParam);
    });

    return queryParams;
  },

  /**
  *
  * Used to get url query string constructed from raml query string
  *
  * @param {Object} queryString - query string extracted from raml
  * @param {Object} types - raml types map
  * @param {String} resolveTo - resolve type to schema or example.
  *
  * @returns {Array} array of pm queryparam objects
  */
  constructQueryString: function (queryString, types, resolveTo) {
    let queryParams = [],
      fakedQueryString;

    if (typeof queryString === 'string') {
      return queryString;
    }

    fakedQueryString = safeSchemaFaker(queryString, types, resolveTo);

    if (_.isObject(fakedQueryString)) {
      _.forEach(fakedQueryString, (value, key) => {
        queryParams.push({
          key: key,
          value: toParamValue(value)
        });
      });
    }

    return queryParams;
  },

  /**
  *
  * Used to get the scheme name from a raml securedBy entry
  *
  * @param {String|Object|null} securedByEntry - scheme name, `{ name: parameters }`, or null (anonymous)
  *
  * @returns {String|null} name of the security scheme
  */
  getSecuritySchemeName: function(securedByEntry) {
    if (_.isString(securedByEntry)) {
      return securedByEntry;
    }

    // the parser serializes `securedBy: [{ oauth_2_0: { scopes: [...] } }]` as a single-key object
    return _.isPlainObject(securedByEntry) ? _.head(_.keys(securedByEntry)) || null : null;
  },

  /**
  *
  * Used to convert raml security schemes to a postman sdk RequestAuth object
  *
  * @param {String|Object} securedBy - raml securedBy entry
  * @param {Object} securitySchemes - object specifying various raml security schemes
  *
  * @returns {Object|null} auth - postman sdk RequestAuth object, or null if the scheme has no postman auth type
  */
  convertSecurityScheme: function(securedBy, securitySchemes) {
    let scheme = _.get(securitySchemes, helper.getSecuritySchemeName(securedBy)),
      authType = _.get(authTypeMap, _.get(scheme, 'type')),
      auth;

    // v2.1 rejects an auth without a known type, so let the caller leave auth unset instead
    if (!authType) {
      return null;
    }

    auth = new RequestAuth();
    auth.type = authType;
    _.isString(scheme.description) && auth.describe(scheme.description);

    return auth;
  },

  /**
  *
  * Used to resolve the security scheme in effect for a request into postman auth, headers and query params
  *
  * @param {Array} securedBy - raml securedBy of the method (or root)
  * @param {Object} securitySchemes - object specifying various raml security schemes
  * @param {Object} types - raml types map
  * @param {String} resolveTo - resolve type to schema or example.
  *
  * @returns {Object} { auth, headers, queryParams } - auth is null when the scheme has no postman auth type
  */
  resolveSecurityScheme: function(securedBy, securitySchemes, types, resolveTo) {
    let securedByEntry = _.head(securedBy),
      scheme = _.get(securitySchemes, helper.getSecuritySchemeName(securedByEntry)),
      auth = helper.convertSecurityScheme(securedByEntry, securitySchemes),
      result = { auth: auth, headers: [], queryParams: [] };

    // Postman's auth helpers already add what known schemes describe (e.g. Authorization), so skip describedBy
    if (auth || !scheme) {
      return result;
    }

    // Pass Through, x-* and other unmapped schemes only work if what they describe is sent as is
    result.headers = _.map(_.get(scheme, 'describedBy.headers'), (header) => {
      return helper.convertHeader(header, types, resolveTo);
    });
    result.queryParams = helper.constructQueryStringFromQueryParams(
      _.get(scheme, 'describedBy.queryParameters'), types, resolveTo
    );

    return result;
  },

  /**
   * Converts the neccessary root level variables to the
   * something that can be added to the collection
   *
   * @param {Array} variablesToAdd - Object containing the root level variables at the root/path-item level
   * @param {String} keyName - an additional key to add the baseUrl to the variable list
   * @param {String} baseUrl - URL from the baseUrl object
   * @returns {Array} modified collection variable array
   */
  convertToPmCollectionVariables: function(variablesToAdd, keyName, baseUrl = '') {
    var variables = [],
      convertedBaseUrl = baseUrl;

    if (variablesToAdd) {
      _.forOwn(variablesToAdd, (value, key) => {
        // 'version' is reserved base URI parameter for RAML 1.0, value of it recieved in enum so special handling
        if (key === 'version') {
          variables.push(new Variable({
            id: key,
            value: toParamValue(_.get(value, 'enum[0]')),
            description: value.description || 'This is version of API schema.'
          }));
        }
        else {
          variables.push(new Variable({
            id: key,
            value: toParamValue(firstDefined(value.default, _.get(value.enum, '[0]'))),
            description: value.description + (value.enum ? ' (is one of ' + value.enum + ')' : '')
          }));
        }
        // replace base url variables according to postman variable identification syntax
        convertedBaseUrl = convertedBaseUrl.replace('{' + key + '}', '{{' + key + '}}');
      });
    }
    if (keyName) {
      variables.push(new Variable({
        id: keyName,
        value: convertedBaseUrl,
        type: 'string'
      }));
    }

    return variables;
  },

  /**
  *
  * Used to convert request part of raml method to a postman sdk request object
  *
  * @param {Object} method - raml method in json format
  * @param {String} url - url of the raml request
  * @param {Object} globalParameters - Object with parameters given at root level of raml spec
  * @param {Object} options - Options to customize generated postman collection
  * @param {Array} pathVariables - Optional path variables array to add value/description of path varibles in url
  *
  * @returns {Object} request - postman sdk request object
  */
  convertToPmRequest: function(method, url, globalParameters, options, pathVariables) {
    let request = new Request(),
      requestUrl = new Url(),
      securedBy = method.securedBy || globalParameters.securedBy,
      security = { auth: null, headers: [], queryParams: [] },
      pmRequestBody;

    method.is && (method = addTraitsToMethod(method, globalParameters.traits));
    requestUrl.update(url);

    // Add path variables of url to request. Assigning a plain array would serialize as `variables`,
    // which isn't part of the v2.1 schema, so Postman would drop their values and descriptions
    if (pathVariables) {
      requestUrl.variables.repopulate(pathVariables);
    }

    if (!_.isEmpty(securedBy) && !_.isEmpty(globalParameters.securitySchemes)) {
      security = helper.resolveSecurityScheme(
        securedBy, globalParameters.securitySchemes, globalParameters.types, options.requestParametersResolution
      );
    }
    security.auth && (request.auth = security.auth);

    if (method.queryParameters) {
      requestUrl.query = helper.constructQueryStringFromQueryParams(
        method.queryParameters, globalParameters.types, options.requestParametersResolution
      );
    }
    else if (method.queryString) {
      requestUrl.query = helper.constructQueryString(
        method.queryString, globalParameters.types, options.requestParametersResolution
      );
    }

    // the method's own query params win over the scheme's; a raw string queryString can't be merged into
    if (!_.isEmpty(security.queryParams) && !_.isString(requestUrl.query)) {
      let methodQuery = method.queryParameters || method.queryString ? requestUrl.query : [];

      requestUrl.query = _.concat(methodQuery, _.reject(security.queryParams, (queryParam) => {
        return _.some(methodQuery, { key: queryParam.key });
      }));
    }

    method.description && (request.description = method.description);

    pmRequestBody = helper.convertToPmBody(method.body, globalParameters.types, options);
    request.body = pmRequestBody.body;
    request.addHeader(pmRequestBody.contentHeader);

    request.url = requestUrl;
    request.method = _.toUpper(method.method);
    _.forEach(method.headers, (header) => {
      request.headers.add(helper.convertHeader(header, globalParameters.types, options.requestParametersResolution));
    });

    // header names are case-insensitive, so `x-api-key` on the method replaces the scheme's `X-API-Key`
    _.forEach(security.headers, (header) => {
      !request.headers.find((existing) => { return _.toLower(existing.key) === _.toLower(header.key); }) &&
        request.headers.add(header);
    });

    return request;
  },

  /**
  *
  * Used to convert raml method to a postman sdk item object
  *
  * @param {Object} method - raml method in json format
  * @param {String} url - url of the raml request
  * @param {Object} globalParameters - Object with parameters given at root level of raml spec
  * @param {Object} options - Options to customize generated postman collection
  * @param {Array} pathVariables - Optional path variables array to add value/description of path varibles in url
  *
  * @returns {Object} item - postman sdk item object
  */
  convertRequestToItem: function (method, url, globalParameters, options, pathVariables) {
    let item = new Item(),
      requestName = _.get(method, 'displayName', url.replace('{{baseUrl}}', '')),
      pmRequest = helper.convertToPmRequest(method, url, globalParameters, options, pathVariables),
      optionsForResponse;

    item.name = requestName;
    item.request = pmRequest;

    if (!_.isEmpty(method.responses)) {
      if (options.exampleParametersResolution !== options.requestParametersResolution) {
        optionsForResponse = _.assign(options, {
          requestParametersResolution: options.exampleParametersResolution
        });
        pmRequest = helper.convertToPmRequest(method, url, globalParameters, optionsForResponse, pathVariables);
      }

      // pass pmRequest.toJSON() as extra fields are added in response for original request object
      _.forEach(helper.convertResponse(method.responses, pmRequest.toJSON(), globalParameters.types, options),
        (res) => {
          item.responses.add(res);
        });
    }

    return item;
  },

  /**
  *
  * Used to add parameters to postman url
  *
  * @param {string} baseUrl - base url string
  * @param {Object} params - raml url parameters object
  * @param {Object} types - raml types map
  *
  * @returns {Object} contains url - postman url string, variables - path variable array
  */
  addParametersToUrl: function(baseUrl, params, types) {
    let paramToReplace,
      paramToBeReplaced,
      variables = [],
      url = baseUrl;

    _.forEach(params, (param, key) => {
      let value = firstDefined(param.default, param.example);

      // only fake when needed, as faking is the expensive part
      _.isNil(value) && (value = safeSchemaFaker(param, types, 'example'));
      variables.push({
        key: key,
        value: toParamValue(value),
        description: (param.description || '') + (param.enum ?
          ' (This can only be one of ' + param.enum.toString() + ')' : '')
      });

      paramToReplace = key;
      paramToBeReplaced = '{' + key + '}';
      url = url.replace(paramToBeReplaced, ':' + paramToReplace);
    });

    return {
      url: url,
      variables: variables
    };
  },

  /**
   *
   * convert childItem to Postman itemGroup if requestCount(no of requests inside childitem) > 1
   * or it is collapsible folder otherwise return postman request
   *
   * @param {string} baseUrl - base url string
   * @param {Object} child - child object can be of type itemGroup or request
   * @param {Object} globalParameters - Object with parameters given at root level of raml spec
   * @param {Object} options - Options to customize generated postman collection
   * @param {Array} pathVariables - Array with all path variables in relative baseUrl and it's value and decription.
   * @returns {*} Postman itemGroup or request
   * @no-unit-test
   */
  convertChildToItemGroup: function(baseUrl, child, globalParameters, options, pathVariables = []) {
    var resource = child,
      itemGroup,
      subChild,
      i,
      displayName = _.get(resource, 'resourceInfo.displayName', resource.name),
      relativeUrl = _.get(resource, 'resourceInfo.relativeUri', ''),
      requestCount,
      resolvedUrl = resolveNodeUrl(baseUrl, resource, globalParameters, pathVariables),
      url = resolvedUrl.url,
      convertedBaseUrl = resolvedUrl.baseUrl;

    pathVariables = resolvedUrl.pathVariables;
    propagateResourceTraits(resource);

    // 3 options:

    // 1. folder with more than one request in its subtree or not collapsible
    if (resource.requestCount > 1 || !resource.collapsible) {
      // only return a Postman folder if this folder has>1 children in its subtree or it's not collapsible
      // otherwise we can end up with 10 levels of unwanted folders with 1 request in the end
      itemGroup = new ItemGroup({
        name: getFolderName(resource),
        description: _.get(resource, 'resourceInfo.description', '')
      });

      // If a folder has only one child and can be collapsed then we collapse the child folder
      // with parent folder.
      if (resource.childCount === 1 && resource.collapsible) {
        let subChild = Object.keys(resource.children)[0],
          resourceSubChild = resource.children[subChild];

        resourceSubChild.name = resource.name + '/' + resourceSubChild.name;

        return this.convertChildToItemGroup(
          convertedBaseUrl, resourceSubChild, globalParameters, options, pathVariables
        );
      }
      // recurse over child leaf nodes
      // and add as children to this folder
      for (i = 0, requestCount = resource.requests.length; i < requestCount; i++) {
        itemGroup.items.add(
          this.convertRequestToItem(resource.requests[i].method, url, globalParameters, options, pathVariables)
        );
      }

      // recurse over child folders
      // and add as child folders to this folder
      for (subChild in resource.children) {
        if (resource.children.hasOwnProperty(subChild) && resource.children[subChild].requestCount > 0) {
          itemGroup.items.add(
            this.convertChildToItemGroup(
              convertedBaseUrl, resource.children[subChild], globalParameters, options, pathVariables
            )
          );
        }
      }

      return itemGroup;
    }

    // 2. it has only 1 direct request of its own
    if (resource.requests.length === 1) {
      return this.convertRequestToItem(resource.requests[0].method, url, globalParameters, options, pathVariables);
    }

    // 3. it's a folder that has no child request
    // but one request somewhere in its child folders
    for (subChild in resource.children) {
      if (resource.children.hasOwnProperty(subChild) && resource.children[subChild].requestCount === 1) {
        if (displayName === relativeUrl) {
          // Change resource name to append parent folder name in child's folder name
          resource.children[subChild].name = resource.name +
            _.get(resource.children[subChild], 'resourceInfo.displayName');
        }

        return this.convertChildToItemGroup(
          convertedBaseUrl,
          resource.children[subChild],
          globalParameters,
          options,
          pathVariables
        );
      }
    }
  },

  /**
   *
   * Converts a trie node to a Postman folder holding its own requests and one sub-folder per child segment.
   * Unlike convertChildToItemGroup it never collapses (`collapseFolders: false`), so a request's folder doesn't
   * depend on its siblings.
   *
   * @param {string} baseUrl - base url string
   * @param {Object} child - trie node
   * @param {Object} globalParameters - Object with parameters given at root level of raml spec
   * @param {Object} options - Options to customize generated postman collection
   * @param {Array} pathVariables - Array with all path variables in relative baseUrl and it's value and decription.
   * @returns {Object} Postman itemGroup
   */
  convertChildToSegmentFolder: function(baseUrl, child, globalParameters, options, pathVariables = []) {
    var resolvedUrl = resolveNodeUrl(baseUrl, child, globalParameters, pathVariables),
      itemGroup = new ItemGroup({
        name: getFolderName(child),
        description: _.get(child, 'resourceInfo.description', '')
      });

    propagateResourceTraits(child);

    _.forEach(child.requests, (request) => {
      itemGroup.items.add(helper.convertRequestToItem(
        request.method, resolvedUrl.url, globalParameters, options, resolvedUrl.pathVariables
      ));
    });

    _.forEach(child.children, (subChild) => {
      // Matches collapse mode, which also drops resources with no methods anywhere below them
      subChild.requestCount > 0 && itemGroup.items.add(helper.convertChildToSegmentFolder(
        resolvedUrl.baseUrl, subChild, globalParameters, options, resolvedUrl.pathVariables
      ));
    });

    return itemGroup;
  },

  /**
   *
   * Converts the whole trie with one folder per URL path segment (`collapseFolders: false`)
   *
   * @param {string} baseUrl - base url string
   * @param {Trie} trie - trie generated from the raml resources
   * @param {Object} globalParameters - Object with parameters given at root level of raml spec
   * @param {Object} options - Options to customize generated postman collection
   * @returns {Array} Postman itemGroups and requests to add at the collection root
   */
  convertTrieToSegmentFolders: function(baseUrl, trie, globalParameters, options) {
    return _.flatMap(trie.root.children, (child) => {
      if (child.requestCount === 0) {
        return [];
      }

      let itemGroup = helper.convertChildToSegmentFolder(baseUrl, child, globalParameters, options);

      // The root resource `/` has no segment to name a folder after, so its requests stay at the collection root
      return child.segment === '/' ? itemGroup.items.all() : [itemGroup];
    });
  },

  /**
   *
   * Generates a Trie structure from the resources object of the RAML 1.0 specification. (Recursive)
   *
   * @param {Trie} trie - trie data structure
   * @param {Object} resources - raml resources
   * @param {Object} globalParameters - some root level parameters (i.e. baseUrl, securitySchema etc)
   * @param {Object} options - Options to customize generated postman collection
   * @returns {void}
   */
  generateTrieFromResources: function (trie, resources, globalParameters, options) {
    var currentPath = '',
      pathLength,
      currentNode,
      isCollapsible,
      path,
      i;

    _.forEach(resources, (resource) => {

      // resource path of current resource relative to baseUri
      path = _.get(resource, 'absoluteUri', '').replace(globalParameters.baseUri, '');

      // discard the leading slash, if it exists
      if (path[0] === '/') {
        path = path.substring(1);
      }

      // split the path into indiv. segments for trie generation
      // unless path it the root endpoint
      currentPath = path === '' ? ['(root)'] : path.split('/').filter((pathItem) => {
        // remove any empty pathItems that might have cropped in
        // due to trailing or double '/' characters
        return pathItem !== '';
      });

      // If resource has displayName or description of it's own than don't collapse folders
      isCollapsible = _.get(resource, 'displayName', null) === resource.relativeUri && !_.has(resource, 'description');
      pathLength = currentPath.length;
      currentNode = trie.root;

      // adding children for the nodes in the trie
      // start at the top-level and do a DFS
      for (i = 0; i < pathLength; i++) {
        if (!currentNode.children[currentPath[i]]) {
          // if the currentPath doesn't already exist at this node, add it as a folder
          currentNode.addChildren(currentPath[i], new Node({
            name: currentPath[i],
            segment: currentPath[i] === '(root)' ? '/' : '/' + currentPath[i],
            // set resourse specific properties only for last path of resource
            resourceInfo: (i === pathLength - 1) ? _.omit(resource, ['resources', 'methods', '__METADATA__']) : {},
            collapsible: (i === pathLength - 1) && isCollapsible,
            requestCount: 0,
            requests: [],
            children: {},
            type: 'item-group',
            childCount: 0
          }));

          // We are keeping the count children in a folder which can be a request or folder
          // For ex- In case of /pets/a/b, pets has 1 childCount (i.e a)
          currentNode.childCount += 1;
        }
        // `/pets/{id}` declared before `/pets` creates `pets` without `/pets`'s displayName, traits etc., which would
        // make the output depend on declaration order. Gated so collapse mode output stays unchanged.
        else if (!options.collapseFolders && i === pathLength - 1 &&
          _.isEmpty(currentNode.children[currentPath[i]].resourceInfo)) {
          currentNode.children[currentPath[i]].resourceInfo =
            _.omit(resource, ['resources', 'methods', '__METADATA__']);
        }
        // requestCount increment for the node we just added
        currentNode.children[currentPath[i]].requestCount += _.get(resource, 'methods.length', 0);
        currentNode = currentNode.children[currentPath[i]];
      }

      // add methods to node
      _.each(resource.methods, (method) => {
        currentNode.addMethod({
          name: method.method,
          method: method,
          type: 'item'
        });
        currentNode.childCount += 1;
      });

      // Recursive strategy needed as nested resources are allowed in RAML
      if (resource.resources) {
        helper.generateTrieFromResources(trie, resource.resources, globalParameters, options);
      }
    });

    return null;
  },

  /**
   * Resolves a resource by inheriting values from global resourceTypes as defined for corresponding resource
   *
   * @param {*} resources - Resource to be resolved
   * @param {*} resourceTypes - Resource types defined at global level of RAML definition
   * @returns {*} - Resolved resource
   */
  resolveResources: function (resources, resourceTypes) {
    const resolveTypesMap = {};

    // calculate resource type map to be used for quick access further
    _.forEach(resourceTypes, (resourceType, index) => {
      let resolveTypeKey = _.head(_.keys(resourceType));

      resolveTypesMap[resolveTypeKey] = index;
    });

    return _.map(resources, (resource) => {
      let resolvedResource = resource,
        inheritedResource;

      if (resource && !_.isEmpty(resource.type)) {
        inheritedResource = _.get(resourceTypes, [resolveTypesMap[resource.type], resource.type]);

        if (inheritedResource) {
          let resolvedMethods = [],
            inheritedResourceData;

          // All methods for resources are defined in methods attribute after parsing RAML
          _.forEach(_.get(resolvedResource, 'methods'), (resourceMethod, index) => {
            let methodName = resourceMethod.method;

            if (_.has(inheritedResource, methodName)) {
              /**
               * If method already exist then merge data by giving more preference to resource data
               * over inherited resource data via resource type
               */
              resolvedResource.methods[index] = _.assign({}, inheritedResource[methodName], resourceMethod);
              resolvedMethods.push(methodName);
            }
          });

          _.forEach(METHODS, (method) => {
            if (_.has(inheritedResource, method) && !_.includes(resolvedMethods, method)) {
              if (!resolvedResource.methods || !_.isArray(resolvedResource.methods)) {
                resolvedResource.methods = [];
              }
              // Add methods present in resource type but not present for corresponding resource
              resolvedResource.methods.push(inheritedResource[method]);
            }
          });

          // Inherit other properties like displayName, description, traits etc.
          inheritedResourceData = _.omit(inheritedResource, _.concat(['usage', 'name'], METHODS));

          resolvedResource = _.assign({}, inheritedResourceData, resolvedResource);
        }
      }

      return resolvedResource;
    });
  },

  addTraitsToMethod
};

module.exports = helper;
